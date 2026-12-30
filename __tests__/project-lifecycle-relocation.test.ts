/**
 * A project held by the MCP server whose index is outside it: what moves with
 * the index when one appears inside, and what a sync does while the project
 * folder is empty.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { optInExternalIndex } from '../src/external-index';
import * as watchdog from '../src/mcp/liveness-watchdog';
import { acquireProject } from '../src/mcp/project-lifecycle';
import { getWriterPidPath, indexMovedTo } from '../src/mcp/writer-lock';

const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-relocate-')));
  process.env.HOME = process.env.USERPROFILE = path.join(tmp, 'home');
  fs.mkdirSync(process.env.HOME);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(savedHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('a held project whose index moves', () => {
  it('has the watchdog watch the current database only', async () => {
    const project = path.join(tmp, 'app');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'a.ts'), 'export function a() {}\n');
    const folder = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null }).folder;
    (await CodeGraph.init(project, { index: true })).close();
    const watched = new Set<string>();
    vi.spyOn(watchdog, 'addWatchdogProgressPaths').mockImplementation((paths) => {
      for (const p of paths) watched.add(p);
      return () => { for (const p of paths) watched.delete(p); };
    });
    const inside = path.join(project, '.codegraph');
    const lease = acquireProject(project, () => CodeGraph.openSync(project), {});
    try {
      await lease.ready();
      expect([...watched]).toContain(path.join(folder, 'codegraph.db'));

      const inside = path.join(project, '.codegraph');
      fs.mkdirSync(inside);
      fs.copyFileSync(path.join(folder, 'codegraph.db'), path.join(inside, 'codegraph.db'));
      // What a server does with a project whose index moved: let go of it and
      // open it anew.
      expect(indexMovedTo(project, lease.cg.getDataDir())).toBe(inside);
    } finally {
      await lease.release();
    }
    expect(watched.size).toBe(0);

    const reopened = acquireProject(project, () => CodeGraph.openSync(project), {});
    try {
      await reopened.ready();
      expect([...watched].sort()).toEqual([path.join(inside, 'codegraph.db'), path.join(inside, 'codegraph.db-wal')]);
    } finally {
      await reopened.release();
    }
  });

  it('never takes the writer slot inside while the external database is still open', async () => {
    const project = path.join(tmp, 'app');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'a.ts'), 'export function a() {}\n');
    const folder = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null }).folder;
    (await CodeGraph.init(project, { index: true })).close();
    const slot = getWriterPidPath(project);
    expect(path.dirname(slot)).toBe(folder);
    // Another server, still catching up, holds the external index.
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(slot, JSON.stringify({ pid: other.pid, mode: 'fallback', startedAt: Date.now(), ready: false }));
    const lease = acquireProject(project, () => CodeGraph.openSync(project), {});
    try {
      const waiting = lease.ready();
      // It is done with the index, and one has appeared inside the project.
      const inside = path.join(project, '.codegraph');
      fs.mkdirSync(inside);
      fs.copyFileSync(path.join(folder, 'codegraph.db'), path.join(inside, 'codegraph.db'));
      fs.rmSync(slot);
      await waiting;

      expect(lease.cg.getDataDir()).toBe(folder);
      expect(fs.existsSync(path.join(inside, 'writer.pid'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(slot, 'utf8')).pid).toBe(process.pid);
    } finally {
      other.kill('SIGKILL');
      await lease.release();
    }
  });
});

/** A project of two source files, indexed outside it unless `inside`. */
async function twoFileProject(inside = false): Promise<string> {
  const project = path.join(tmp, 'app');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  for (const name of ['a', 'b']) {
    fs.writeFileSync(path.join(project, 'src', `${name}.ts`), `export function ${name}() {}\n`);
  }
  if (!inside) optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
  (await CodeGraph.init(project, { index: true })).close();
  return project;
}

const indexedPaths = (cg: CodeGraph): string[] => cg.getFiles().map((f) => f.path).sort();
const EMPTY = /No source files found/;

describe('an external index whose project folder holds no source file', () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore' });
  };

  it('keeps every file when a repository still lists the sources that are gone', async () => {
    const project = await twoFileProject();
    git(project, 'init', '-q');
    git(project, 'add', '.');
    git(project, 'commit', '-qm', 'sources');
    fs.rmSync(path.join(project, 'src'), { recursive: true });
    const cg = CodeGraph.openSync(project);
    try {
      await expect(cg.sync()).rejects.toThrow(EMPTY);
      expect(indexedPaths(cg)).toEqual(['src/a.ts', 'src/b.ts']);
    } finally {
      cg.close();
    }
  });

  it('keeps every file on a scoped sync of the removed paths, and still removes a single one', async () => {
    const project = await twoFileProject();
    const cg = CodeGraph.openSync(project);
    try {
      fs.renameSync(path.join(project, 'src'), path.join(tmp, 'away'));
      await expect(cg.sync({ paths: ['src/a.ts'] })).rejects.toThrow(EMPTY);
      expect(indexedPaths(cg)).toEqual(['src/a.ts', 'src/b.ts']);

      fs.renameSync(path.join(tmp, 'away'), path.join(project, 'src'));
      fs.rmSync(path.join(project, 'src', 'a.ts'));
      await cg.sync({ paths: ['src/a.ts'] });
      expect(indexedPaths(cg)).toEqual(['src/b.ts']);

      // The last indexed file goes, another source takes its place.
      fs.renameSync(path.join(project, 'src', 'b.ts'), path.join(project, 'src', 'c.ts'));
      await cg.sync({ paths: ['src/b.ts'] });
      expect(indexedPaths(cg)).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it('leaves an index inside the project to empty as before', async () => {
    const project = await twoFileProject(true);
    const cg = CodeGraph.openSync(project);
    try {
      fs.rmSync(path.join(project, 'src'), { recursive: true });
      await cg.sync({ paths: ['src/a.ts'] });
      expect(indexedPaths(cg)).toEqual(['src/b.ts']);
      await cg.sync();
      expect(indexedPaths(cg)).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it('has a held project back off, and catch up once the files are back', async () => {
    const project = await twoFileProject();
    fs.renameSync(path.join(project, 'src'), path.join(tmp, 'away'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const failures = () => stderr.mock.calls.filter(([line]) => String(line).includes('Catch-up sync failed')).length;
    const lease = acquireProject(project, () => CodeGraph.openSync(project), {});
    try {
      await lease.ready();
      expect(failures()).toBe(1);
      // The timer and every call come back at once; neither scans again yet.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      await lease.ready();
      expect(failures()).toBe(1);

      fs.renameSync(path.join(tmp, 'away'), path.join(project, 'src'));
      fs.writeFileSync(path.join(project, 'src', 'c.ts'), 'export function c() {}\n');
      const deadline = Date.now() + 20_000;
      while (!indexedPaths(lease.cg).includes('src/c.ts') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(indexedPaths(lease.cg)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    } finally {
      await lease.release();
    }
  }, 40_000);

  it('keeps a watching server waiting through an empty folder, and syncs again once the files are back', async () => {
    const project = await twoFileProject();
    const lease = acquireProject(project, () => CodeGraph.openSync(project), { debounceMs: 20 });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await lease.ready();
      expect(lease.cg.isWatching()).toBe(true);
      const sync = lease.cg.sync.bind(lease.cg);
      let refused = 0;
      vi.spyOn(lease.cg, 'sync').mockImplementation((options) => sync(options).catch((err) => {
        if (err.code === 'PROJECT_EMPTY') refused++;
        throw err;
      }));

      fs.renameSync(path.join(project, 'src'), path.join(tmp, 'away'));
      // One more than the failures that switch auto-sync off.
      await vi.waitFor(() => expect(refused).toBeGreaterThan(6), { timeout: 20_000, interval: 50 });
      expect(lease.cg.isWatcherDegraded()).toBe(false);
      expect(indexedPaths(lease.cg)).toEqual(['src/a.ts', 'src/b.ts']);

      fs.renameSync(path.join(tmp, 'away'), path.join(project, 'src'));
      fs.writeFileSync(path.join(project, 'src', 'c.ts'), 'export function c() {}\n');
      await vi.waitFor(() => expect(indexedPaths(lease.cg)).toContain('src/c.ts'), { timeout: 20_000, interval: 50 });
    } finally {
      await lease.release();
    }
  }, 60_000);

});
