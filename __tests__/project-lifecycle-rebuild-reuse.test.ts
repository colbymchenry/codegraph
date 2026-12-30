import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import * as processBirth from '../src/mcp/process-birth';
import { acquireProject } from '../src/mcp/project-lifecycle';
import * as writerLock from '../src/mcp/writer-lock';

const supportsBirth = process.platform === 'linux' || process.platform === 'darwin';
const birthDomain = process.platform === 'linux'
  ? 'linux:12345678-abcd-1234-9abc-123456789abc:4026531836:4026531834'
  : 'darwin:12345678-abcd-1234-9abc-123456789abc';
const currentBirth = birthDomain + ':2';

describe('fallback writer ownership during a rebuild', () => {
  let root: string;
  let rebuildPath: string;
  let writerPath: string;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-reuse-')));
    const cg = await CodeGraph.init(root);
    cg.close();
    rebuildPath = writerLock.getWriterPidPath(root, 'rebuild.pid');
    writerPath = writerLock.getWriterPidPath(root);
    // The Vitest parent is live and separate from this process.
    fs.writeFileSync(rebuildPath, JSON.stringify({
      pid: process.ppid, mode: 'rebuild', startedAt: 1,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function openProject() {
    const sync = vi.fn(async () => ({ filesAdded: 0, filesModified: 0, filesRemoved: 0, durationMs: 1 }));
    const graph = { watch: () => false, isIndexing: () => false, close: () => {}, sync };
    return { lease: acquireProject(root, () => graph as unknown as CodeGraph, {}), sync };
  }

  function writeSelfRecord(birth?: string) {
    const record = {
      pid: process.pid, mode: 'fallback', startedAt: 1,
      ...(birth === undefined ? {} : { processBirth: birth }),
    };
    fs.writeFileSync(writerPath, JSON.stringify(record));
    return record;
  }

  it.runIf(supportsBirth)('waits to replace a recycled writer PID until the rebuild finishes', async () => {
    const stale = writeSelfRecord(birthDomain + ':1');
    vi.spyOn(processBirth, 'readProcessBirth').mockReturnValue(currentBirth);
    const { lease, sync } = openProject();
    try {
      await lease.ready();
      expect(sync).not.toHaveBeenCalled();
      expect(fs.readFileSync(writerPath, 'utf8')).toBe(JSON.stringify(stale));

      fs.unlinkSync(rebuildPath);
      await lease.ready();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(writerLock.readWriterLock(root)).toMatchObject({
        pid: process.pid, mode: 'fallback', processBirth: currentBirth, ready: true,
      });
    } finally {
      await lease.release();
    }
  });

  it.runIf(supportsBirth)('defers the writer claim when birth verification is unavailable', async () => {
    const record = writeSelfRecord(currentBirth);
    const lookup = vi.spyOn(processBirth, 'readProcessBirth').mockReturnValue(undefined);
    const claim = vi.spyOn(writerLock, 'tryAcquireWriterLock');
    const { lease, sync } = openProject();
    try {
      await lease.ready();
      expect(claim).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      expect(fs.readFileSync(writerPath, 'utf8')).toBe(JSON.stringify(record));

      fs.unlinkSync(rebuildPath);
      await lease.ready();
      expect(sync).not.toHaveBeenCalled();
      expect(fs.readFileSync(writerPath, 'utf8')).toBe(JSON.stringify(record));

      lookup.mockReturnValue(currentBirth);
      await lease.ready();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(writerLock.readWriterLock(root)).toEqual({ ...record, ready: true });
    } finally {
      await lease.release();
    }
  });

  it('defers the writer claim when the recorded birth format is unsupported', async () => {
    const record = writeSelfRecord('unsupported:1');
    const claim = vi.spyOn(writerLock, 'tryAcquireWriterLock');
    const { lease, sync } = openProject();
    try {
      await lease.ready();
      expect(claim).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      expect(fs.readFileSync(writerPath, 'utf8')).toBe(JSON.stringify(record));
    } finally {
      await lease.release();
    }
  });

  it.runIf(supportsBirth)('continues with the existing writer when both PID and birth match', async () => {
    const own = writeSelfRecord(currentBirth);
    vi.spyOn(processBirth, 'readProcessBirth').mockReturnValue(currentBirth);
    const { lease, sync } = openProject();
    try {
      await lease.ready();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(writerLock.readWriterLock(root)).toEqual({ ...own, ready: true });
    } finally {
      await lease.release();
    }
  });

  it('continues with an existing legacy writer record for this PID', async () => {
    const own = writeSelfRecord();
    vi.spyOn(processBirth, 'readProcessBirth').mockReturnValue(undefined);
    const { lease, sync } = openProject();
    try {
      await lease.ready();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(writerLock.readWriterLock(root)).toEqual({ ...own, ready: true });
    } finally {
      await lease.release();
    }
  });

  it('leaves a free writer slot for a rebuild holding a legacy marker', async () => {
    const { lease, sync } = openProject();
    try {
      await lease.ready();
      expect(sync).not.toHaveBeenCalled();
      expect(fs.existsSync(writerPath)).toBe(false);

      fs.unlinkSync(rebuildPath);
      await lease.ready();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(writerLock.readWriterLock(root)).toMatchObject({ pid: process.pid, mode: 'fallback', ready: true });
    } finally {
      await lease.release();
    }
  });
});
