import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { tryAcquireDaemonLock } from '../src/mcp/daemon';
import { tryAcquireWriterLock } from '../src/mcp/writer-lock';

describe('locks for a removed project (#3674)', () => {
  let parent: string;
  beforeEach(() => { parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cg3674-')); });
  afterEach(() => fs.rmSync(parent, { recursive: true, force: true }));

  it.each([
    ['daemon', (root: string) => tryAcquireDaemonLock(root)],
    ['writer', (root: string) => tryAcquireWriterLock(root, 'fallback')],
  ])('%s lock does not recreate the removed project', (_kind, acquire) => {
    const root = path.join(parent, 'removed-worktree');
    expect(() => acquire(root)).toThrow();
    expect(fs.existsSync(root)).toBe(false);
  });

  it.each([
    ['daemon', (root: string) => tryAcquireDaemonLock(root)],
    ['writer', (root: string) => tryAcquireWriterLock(root, 'fallback')],
  ])('%s lock creates the data directory in an existing project', (_kind, acquire) => {
    const root = path.join(parent, 'existing-worktree');
    fs.mkdirSync(root);
    expect(acquire(root).kind).toBe('acquired');
    expect(fs.statSync(path.join(root, '.codegraph')).isDirectory()).toBe(true);
  });
});
