/**
 * A linked git worktree below the indexed folder is a second working view of
 * a repo, not more code (#848). Indexing it lists every symbol of that repo
 * twice.
 *
 * #868 skipped one where git lists the files: a nested `.git` is classified,
 * and a worktree's is a FILE pointing into some repo's `.git/worktrees/`.
 * Two readers never asked (#3495):
 *
 *  - the filesystem walk, which lists the files when git does not answer for
 *    the root: a plain folder holding several repos, where the usual
 *    `git worktree add ../<repo>-<topic>` puts the worktree right beside its
 *    repo;
 *  - the scope matcher of a scoped sync and of the watcher, which judge one
 *    path at a time and knew a worktree only by a `.gitignore` rule. That one
 *    let an edit inside a worktree into the index of a git repo as well, until
 *    the next full sync took it out again.
 *
 * What stays indexed: an ordinary nested repo, a submodule checkout, and the
 * root itself when CodeGraph runs inside a worktree.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import CodeGraph from '../src/index';
import { scanDirectory, buildScopeIgnore } from '../src/extraction';
import { FileWatcher, __emitWatchEventForTests } from '../src/sync/watcher';
import { clearProjectConfigCache } from '../src/project-config';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A repo at `dir` holding `a.ts`, with one commit. */
function makeRepo(dir: string, source = 'export function onlyOnce() { return 1; }\n'): void {
  write(path.join(dir, 'a.ts'), source);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'one');
}

describe('linked git worktrees below the indexed folder (#3495)', () => {
  const temps: string[] = [];
  const graphs: CodeGraph[] = [];
  const watchers: FileWatcher[] = [];
  /** The indexed folder: a plain one, holding a repo `app` and a worktree `app-feature` of it. */
  let ws: string;

  const temp = (name: string): string => {
    // realpath: git writes the worktree's pointer with the resolved path.
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cg-linked-worktree-${name}-`)));
    temps.push(dir);
    return dir;
  };

  const open = async (root: string): Promise<CodeGraph> => {
    const cg = await CodeGraph.init(root, { index: true });
    graphs.push(cg);
    return cg;
  };

  const indexed = (cg: CodeGraph): string[] => cg.getFiles().map((f) => f.path).sort();

  const watch = async (root: string): Promise<FileWatcher> => {
    const watcher = new FileWatcher(root, async () => ({ filesChanged: 0, durationMs: 0 }), {
      inertForTests: true,
      debounceMs: 10_000,
    });
    watchers.push(watcher);
    watcher.start();
    await watcher.waitUntilReady();
    return watcher;
  };

  const pending = (watcher: FileWatcher): string[] => watcher.getPendingFiles().map((p) => p.path).sort();

  beforeEach(() => {
    clearProjectConfigCache();
    ws = temp('ws');
    makeRepo(path.join(ws, 'app'));
    git(path.join(ws, 'app'), 'worktree', 'add', '-q', '../app-feature', '-b', 'feature');
  });

  afterEach(() => {
    for (const watcher of watchers.splice(0)) watcher.stop();
    for (const cg of graphs.splice(0)) cg.close();
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    clearProjectConfigCache();
  });

  describe('the first index', () => {
    it('skips a worktree beside its repo', async () => {
      expect(scanDirectory(ws)).toEqual(['app/a.ts']);
      const cg = await open(ws);
      expect(indexed(cg)).toEqual(['app/a.ts']);
      expect(cg.getNodesByKind('function').filter((n) => n.name === 'onlyOnce')).toHaveLength(1);
    });

    it('skips one at any depth', () => {
      makeRepo(path.join(ws, 'teams/web/shop'));
      git(path.join(ws, 'teams/web/shop'), 'worktree', 'add', '-q', '../shop-topic', '-b', 'topic');
      git(path.join(ws, 'teams/web/shop'), 'worktree', 'add', '-q', path.join(ws, 'scratch/one/two/three/four/five/shop'), '-b', 'deep');
      expect(scanDirectory(ws).sort()).toEqual(['app/a.ts', 'teams/web/shop/a.ts']);
    });

    it('skips one whose repo is outside the indexed folder', () => {
      const elsewhere = temp('elsewhere');
      makeRepo(path.join(elsewhere, 'lib'));
      git(path.join(elsewhere, 'lib'), 'worktree', 'add', '-q', path.join(ws, 'lib-review'), '-b', 'review');
      expect(fs.existsSync(path.join(ws, 'lib-review/a.ts'))).toBe(true);
      expect(scanDirectory(ws)).toEqual(['app/a.ts']);
    });

    it("skips a worktree of a submodule, and one whose pointer is written with Windows's separators", () => {
      write(path.join(ws, 'common-topic/c.ts'), 'export const c = 1;\n');
      write(path.join(ws, 'common-topic/.git'), 'gitdir: /repos/host/.git/modules/common/worktrees/common-topic\n');
      write(path.join(ws, 'win-topic/w.ts'), 'export const w = 1;\n');
      write(path.join(ws, 'win-topic/.git'), 'gitdir: C:\\repos\\app\\.git\\worktrees\\win-topic\n');
      expect(scanDirectory(ws)).toEqual(['app/a.ts']);
    });

    it('still indexes an ordinary nested repo, a submodule checkout and a folder whose `.git` names no worktree', () => {
      makeRepo(path.join(ws, 'api'), 'export function api() { return 1; }\n');
      // A submodule's checkout points into `.git/modules/<name>`, with no `worktrees/`.
      write(path.join(ws, 'host/libs/core/l.ts'), 'export const l = 1;\n');
      write(path.join(ws, 'host/libs/core/.git'), 'gitdir: ../../.git/modules/libs/core\n');
      write(path.join(ws, 'notes/n.ts'), 'export const n = 1;\n');
      write(path.join(ws, 'notes/.git'), 'not a pointer\n');
      // A folder that is merely named like git's own.
      write(path.join(ws, 'docs/worktrees/d.ts'), 'export const d = 1;\n');
      expect(scanDirectory(ws).sort()).toEqual(['api/a.ts', 'app/a.ts', 'docs/worktrees/d.ts', 'host/libs/core/l.ts', 'notes/n.ts']);
    });

    it('still indexes the root when CodeGraph runs inside a worktree', async () => {
      // Where git lists the files.
      expect(scanDirectory(path.join(ws, 'app-feature'))).toEqual(['a.ts']);
      expect(buildScopeIgnore(path.join(ws, 'app-feature')).ignores('a.ts')).toBe(false);
      // And where it cannot: the pointer names a repo that is not there, so the walk lists them.
      const orphan = temp('orphan');
      write(path.join(orphan, '.git'), 'gitdir: /nowhere/app/.git/worktrees/orphan\n');
      write(path.join(orphan, 'src/o.ts'), 'export function orphaned() { return 1; }\n');
      expect(scanDirectory(orphan)).toEqual(['src/o.ts']);
      const cg = await open(orphan);
      expect(indexed(cg)).toEqual(['src/o.ts']);
      fs.writeFileSync(path.join(orphan, 'src/o.ts'), 'export function orphaned() { return 2; }\nexport function more() {}\n');
      await cg.sync({ paths: ['src/o.ts'] });
      expect(cg.getNodesByKind('function').map((n) => n.name).sort()).toEqual(['more', 'orphaned']);
    });

    it('still indexes a worktree that `include` in codegraph.json names', () => {
      fs.writeFileSync(path.join(ws, 'codegraph.json'), JSON.stringify({ include: ['app-feature/**'] }));
      clearProjectConfigCache();
      expect(scanDirectory(ws).sort()).toEqual(['app-feature/a.ts', 'app/a.ts']);
      expect(buildScopeIgnore(ws).ignores('app-feature/a.ts')).toBe(false);
    });
  });

  describe('a sync', () => {
    it('takes out, in full, the worktree files an earlier version indexed', async () => {
      // As 1.6.5 indexed it: with the pointer out of sight the worktree is a plain folder.
      fs.renameSync(path.join(ws, 'app-feature/.git'), path.join(ws, 'app-feature.git'));
      const cg = await open(ws);
      expect(indexed(cg)).toEqual(['app-feature/a.ts', 'app/a.ts']);
      fs.renameSync(path.join(ws, 'app-feature.git'), path.join(ws, 'app-feature/.git'));

      expect(cg.getChangedFiles().removed).toEqual(['app-feature/a.ts']);
      await cg.sync();
      expect(indexed(cg)).toEqual(['app/a.ts']);
      expect(cg.getNodesByKind('function').filter((n) => n.name === 'onlyOnce')).toHaveLength(1);
    });

    it('does not index an edit inside a worktree, scoped to that file', async () => {
      const cg = await open(ws);
      fs.writeFileSync(path.join(ws, 'app-feature/a.ts'), 'export function onlyOnce() { return 2; }\nexport function added() {}\n');
      write(path.join(ws, 'app-feature/src/deep/new.ts'), 'export function deep() {}\n');
      await cg.sync({ paths: ['app-feature/a.ts', 'app-feature/src/deep/new.ts'] });
      expect(indexed(cg)).toEqual(['app/a.ts']);
      // The repo beside it is synced as before.
      fs.writeFileSync(path.join(ws, 'app/a.ts'), 'export function onlyOnce() { return 3; }\nexport function inRepo() {}\n');
      await cg.sync({ paths: ['app/a.ts'] });
      expect(cg.getNodesByKind('function').map((n) => n.name).sort()).toEqual(['inRepo', 'onlyOnce']);
    });

    it('takes a worktree file out when a scoped sync names it', async () => {
      fs.renameSync(path.join(ws, 'app-feature/.git'), path.join(ws, 'app-feature.git'));
      const cg = await open(ws);
      fs.renameSync(path.join(ws, 'app-feature.git'), path.join(ws, 'app-feature/.git'));
      await cg.sync({ paths: ['app-feature/a.ts'] });
      expect(indexed(cg)).toEqual(['app/a.ts']);
    });

    it('does not index an edit inside a worktree nested in the indexed repo', async () => {
      // git lists the files here, and never those of the worktree. The scoped
      // sync took the path it was handed all the same.
      const repo = temp('repo');
      makeRepo(repo);
      git(repo, 'worktree', 'add', '-q', 'trees/feature', '-b', 'feature');
      const cg = await open(repo);
      expect(indexed(cg)).toEqual(['a.ts']);
      fs.writeFileSync(path.join(repo, 'trees/feature/a.ts'), 'export function onlyOnce() { return 2; }\n');
      await cg.sync({ paths: ['trees/feature/a.ts'] });
      expect(indexed(cg)).toEqual(['a.ts']);
    });

    it('sees a worktree that took the place of a folder it has just synced', async () => {
      const cg = await open(ws);
      write(path.join(ws, 'swap/s.ts'), 'export function swapped() {}\n');
      await cg.sync({ paths: ['swap/s.ts'] });
      expect(indexed(cg)).toEqual(['app/a.ts', 'swap/s.ts']);
      fs.rmSync(path.join(ws, 'swap'), { recursive: true, force: true });
      git(path.join(ws, 'app'), 'worktree', 'add', '-q', '../swap', '-b', 'swap');
      await cg.sync({ paths: ['swap/s.ts', 'swap/a.ts'] });
      expect(indexed(cg)).toEqual(['app/a.ts']);
    });

    it('does not report worktree files as new', async () => {
      const cg = await open(ws);
      write(path.join(ws, 'app-feature/b.ts'), 'export function b() {}\n');
      write(path.join(ws, 'app/b.ts'), 'export function b() {}\n');
      expect(cg.getChangedFiles()).toEqual({ added: ['app/b.ts'], modified: [], removed: [] });
    });
  });

  describe('the watcher', () => {
    it('drops an edit inside a worktree made after it started', async () => {
      const watcher = await watch(ws);
      git(path.join(ws, 'app'), 'worktree', 'add', '-q', '../app-later', '-b', 'later');
      write(path.join(ws, 'app-later/src/x.ts'), 'export const x = 1;\n');
      __emitWatchEventForTests(ws, 'app-later/a.ts');
      __emitWatchEventForTests(ws, 'app-later/src/x.ts');
      __emitWatchEventForTests(ws, 'app-feature/a.ts');
      expect(pending(watcher)).toEqual([]);
      __emitWatchEventForTests(ws, 'app/a.ts');
      expect(pending(watcher)).toEqual(['app/a.ts']);
    });

    it('drops one inside a worktree nested in the indexed repo', async () => {
      const repo = temp('repo');
      makeRepo(repo);
      const watcher = await watch(repo);
      git(repo, 'worktree', 'add', '-q', 'trees/feature', '-b', 'feature');
      __emitWatchEventForTests(repo, 'trees/feature/a.ts');
      expect(pending(watcher)).toEqual([]);
      __emitWatchEventForTests(repo, 'a.ts');
      expect(pending(watcher)).toEqual(['a.ts']);
    });

    it('takes edits again once the folder is a worktree no longer', async () => {
      const watcher = await watch(ws);
      __emitWatchEventForTests(ws, 'app-feature/a.ts');
      expect(pending(watcher)).toEqual([]);
      // `git worktree remove`, then a plain folder under the same name.
      git(path.join(ws, 'app'), 'worktree', 'remove', '--force', '../app-feature');
      write(path.join(ws, 'app-feature/a.ts'), 'export function plain() {}\n');
      __emitWatchEventForTests(ws, 'app-feature/a.ts');
      expect(pending(watcher)).toEqual(['app-feature/a.ts']);
    });

    it('prunes the worktree folder itself, which is what the per-directory watch tree asks', () => {
      const scope = buildScopeIgnore(ws);
      expect(scope.ignores('app-feature/')).toBe(true);
      expect(scope.ignores('app-feature/src/deep/')).toBe(true);
      expect(scope.ignores('app/')).toBe(false);
      expect(scope.ignores('app/src/')).toBe(false);
    });
  });
});
