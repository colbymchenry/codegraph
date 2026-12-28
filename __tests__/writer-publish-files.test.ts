import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  markWriterReady,
  readWriterLock,
  swapWriterLock,
  tryAcquireWriterLock,
  type WriterLockInfo,
} from '../src/mcp/writer-lock';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const userContents = 'user data\n';
const otherPid = process.pid === 1 ? 2 : 1;

describe.each(['ready', 'swap'] as const)('writer %s publishing', (operation) => {
  let root: string;
  let pidPath: string;
  let staged: string;
  let current: WriterLockInfo;
  let next: WriterLockInfo;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-writer-publish-files-'));
    const acquired = tryAcquireWriterLock(root, 'direct');
    if (acquired.kind !== 'acquired') throw new Error('Could not acquire the test writer lock');
    pidPath = acquired.pidPath;
    current = acquired.info;
    staged = `${pidPath}.${process.pid}.${operation}.tmp`;
    next = operation === 'ready'
      ? { ...current, ready: true }
      : { ...current, pid: otherPid, mode: 'handover' };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function publish(fromPid = current.pid): boolean {
    return operation === 'ready' ? markWriterReady(root) : swapWriterLock(root, fromPid, next);
  }

  function checkCollision(target?: string): void {
    const originalRecord = fs.readFileSync(pidPath, 'utf8');
    const entry = fs.lstatSync(staged, { bigint: true });
    expect.soft(publish()).toBe(false);
    expect.soft(fs.readFileSync(pidPath, 'utf8')).toBe(originalRecord);
    const stillThere = fs.lstatSync(staged, { bigint: true, throwIfNoEntry: false });
    expect.soft(stillThere?.dev).toBe(entry.dev);
    expect.soft(stillThere?.ino).toBe(entry.ino);
    expect.soft(stillThere?.isSymbolicLink()).toBe(entry.isSymbolicLink());
    if (stillThere) expect.soft(fs.readFileSync(staged, 'utf8')).toBe(userContents);
    if (target) expect.soft(fs.readFileSync(target, 'utf8')).toBe(userContents);
    if (!stillThere) return;

    fs.unlinkSync(staged);
    expect(publish()).toBe(true);
    expect(readWriterLock(root)).toEqual(next);
    expect(fs.lstatSync(staged, { throwIfNoEntry: false })).toBeUndefined();
    if (target) expect(fs.readFileSync(target, 'utf8')).toBe(userContents);
  }

  it('preserves a regular file at the staging path and publishes after it is removed', () => {
    fs.writeFileSync(staged, userContents);
    checkCollision();
  });

  it('preserves a hard link and its target and publishes after the link is removed', () => {
    const target = path.join(root, 'user-file');
    fs.writeFileSync(target, userContents);
    fs.linkSync(target, staged);
    checkCollision(target);
  });

  it.runIf(process.platform !== 'win32')(
    'preserves a symlink and its target and publishes after the link is removed',
    () => {
      const target = path.join(root, 'user-file');
      fs.writeFileSync(target, userContents);
      fs.symlinkSync(target, staged);
      checkCollision(target);
    },
  );

  it('leaves the staging path alone when the writer belongs to a different PID', () => {
    if (operation === 'ready') {
      fs.writeFileSync(pidPath, JSON.stringify({ ...current, pid: otherPid }) + '\n');
    }
    const originalRecord = fs.readFileSync(pidPath, 'utf8');
    fs.writeFileSync(staged, userContents);
    expect(publish(otherPid)).toBe(false);
    expect(fs.readFileSync(staged, 'utf8')).toBe(userContents);
    expect(fs.readFileSync(pidPath, 'utf8')).toBe(originalRecord);
  });

  it('cleans up an incomplete staged record and publishes on the next call', () => {
    const originalRecord = fs.readFileSync(pidPath, 'utf8');
    const writeFile = fs.writeFileSync;
    let partialRecord: string | undefined;
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
      writeFile(file, 'partial');
      partialRecord = fs.readFileSync(staged, 'utf8');
      throw new Error('simulated write failure');
    });

    expect(publish()).toBe(false);
    expect(partialRecord).toBe('partial');
    expect(fs.readFileSync(pidPath, 'utf8')).toBe(originalRecord);
    expect(fs.lstatSync(staged, { throwIfNoEntry: false })).toBeUndefined();

    write.mockRestore();
    expect(publish()).toBe(true);
    expect(readWriterLock(root)).toEqual(next);
    expect(fs.lstatSync(staged, { throwIfNoEntry: false })).toBeUndefined();
  });

  it('leaves a replacement staging file in place when the rename fails', () => {
    const originalRecord = fs.readFileSync(pidPath, 'utf8');
    const renameFile = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce((source) => {
      renameFile(source, path.join(root, 'displaced-stage'));
      fs.writeFileSync(staged, userContents, { flag: 'wx' });
      throw new Error('simulated rename failure');
    });

    expect(publish()).toBe(false);
    expect(fs.readFileSync(staged, 'utf8')).toBe(userContents);
    expect(fs.readFileSync(pidPath, 'utf8')).toBe(originalRecord);

    rename.mockRestore();
    fs.unlinkSync(staged);
    expect(publish()).toBe(true);
    expect(readWriterLock(root)).toEqual(next);
    expect(fs.lstatSync(staged, { throwIfNoEntry: false })).toBeUndefined();
  });
});
