import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWriterPidPath, readWriterLock, tryAcquireWriterLock, type WriterAcquireResult } from '../src/mcp/writer-lock';

const writerLockModule = path.resolve(__dirname, '../dist/mcp/writer-lock.js');

// Stop just before the filesystem operation, with the real process and file
// still in place while the parent tries to acquire the same lock.
const childScript = `
  const fs = require('fs');
  const [modulePath, root, pauseAt, resumePath] = process.argv.slice(1);
  const { getWriterPidPath, tryAcquireWriterLock } = require(modulePath);
  const pidPath = getWriterPidPath(root);

  function pause() {
    process.send('paused');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(resumePath)) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the lock test to resume');
      Atomics.wait(wait, 0, 0, 5);
    }
  }

  if (pauseAt === 'unlink') {
    const unlinkSync = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      if (file === pidPath) pause();
      return unlinkSync(file);
    };
  }

  if (pauseAt === 'create') {
    const { linkSync, openSync } = fs;
    fs.linkSync = (source, target) => {
      if (target === pidPath) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      return linkSync(source, target);
    };
    fs.openSync = (...args) => {
      const fd = openSync(...args);
      if (args[0] === pidPath && args[1] === 'wx') pause();
      return fd;
    };
  }

  process.on('disconnect', () => process.exit(0));
  process.send(tryAcquireWriterLock(root, 'direct'));
`;

describe('writer lock stale takeover', () => {
  let root: string;
  let pidPath: string;
  let resumePath: string;
  const children = new Set<ChildProcess>();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-writer-takeover-'));
    pidPath = getWriterPidPath(root);
    resumePath = path.join(root, 'resume');
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const child of children) await killChild(child);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function startChild(pauseAt = ''): ChildProcess {
    const child = spawn(process.execPath, [
      '-e', childScript, writerLockModule, root, pauseAt, resumePath,
    ], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    children.add(child);
    return child;
  }

  async function killChild(child: ChildProcess): Promise<void> {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    children.delete(child);
  }

  async function nextMessage(child: ChildProcess): Promise<WriterAcquireResult | 'paused'> {
    const exited = new AbortController();
    const onExit = () => exited.abort(new Error('Writer lock child exited before sending its result'));
    child.once('exit', onExit);
    try {
      const [message] = await once(child, 'message', { signal: AbortSignal.any([exited.signal, AbortSignal.timeout(10000)]) });
      return message;
    } finally {
      child.off('exit', onExit);
    }
  }

  async function resume(child: ChildProcess): Promise<WriterAcquireResult | 'paused'> {
    const result = nextMessage(child);
    fs.writeFileSync(resumePath, '');
    return result;
  }

  it('lets only one live contender acquire a SIGKILLed writer’s lock', async () => {
    const holder = startChild();
    expect(await nextMessage(holder)).toMatchObject({ kind: 'acquired', info: { pid: holder.pid } });
    await killChild(holder);
    expect(readWriterLock(root)?.pid).toBe(holder.pid);

    const first = startChild('unlink');
    expect(await nextMessage(first)).toBe('paused');
    const secondResult = tryAcquireWriterLock(root, 'fallback');
    const firstResult = await resume(first);

    const acquired = [firstResult, secondResult].filter((result) => result !== 'paused' && result.kind === 'acquired');
    const [winner] = acquired;
    expect(acquired).toHaveLength(1);
    expect(readWriterLock(root)).toEqual(winner?.info);
  }, 30000);

  it('preserves a fresh empty lock while its exclusive creator is writing the PID', async () => {
    const holder = startChild('create');
    expect(await nextMessage(holder)).toBe('paused');
    expect(fs.readFileSync(pidPath, 'utf8')).toBe('');
    vi.spyOn(Date, 'now').mockReturnValue(fs.statSync(pidPath).mtimeMs);
    const contender = tryAcquireWriterLock(root, 'fallback');
    const owner = await resume(holder);

    expect(owner).toMatchObject({ kind: 'acquired', info: { pid: holder.pid } });
    expect(contender).toMatchObject({ kind: 'taken', existing: null });
    expect(readWriterLock(root)?.pid).toBe(holder.pid);
  }, 30000);

  it('recovers an abandoned empty lock', () => {
    fs.writeFileSync(pidPath, '');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(pidPath, old, old);

    expect(tryAcquireWriterLock(root, 'fallback')).toMatchObject({ kind: 'acquired', info: { pid: process.pid } });
    expect(readWriterLock(root)?.pid).toBe(process.pid);
  });
});
