/**
 * `codegraph.json` `include` — force first-party source INTO the index even when
 * `.gitignore` would drop it.
 *
 * The whitelist `includeIgnored` never was: that one only revives *embedded git
 * repos* inside ignored dirs (#622/#699), so pure source gitignored out of Git
 * (the SVN+Git dual-VCS case — committed to SVN, `.gitignore`d so it never lands
 * in Git) had no way in. Three layers under test:
 *   1. Loader: parse/validate/cache, mirroring the `exclude` loader.
 *   2. Behavior: `scanDirectory` adds included paths on BOTH the git
 *      (`git ls-files`) and non-git (filesystem walk) enumeration paths.
 *   3. Scope: `buildScopeIgnore` (the watcher's source of truth) treats an
 *      included file — and the gitignored dirs leading to it — as not-ignored.
 *
 * Invariants: an explicit `exclude` still wins; built-in default-ignored dirs
 * (`node_modules`, …) are never resurfaced; every loader failure mode degrades
 * to the zero-config default (force nothing in), never a throw.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { CodeGraph } from '../src';
import {
  loadIncludePatterns,
  loadExcludePatterns,
  loadExtensionOverrides,
  loadIncludeIgnoredPatterns,
  clearProjectConfigCache,
} from '../src/project-config';
import {
  buildScopeIgnore,
  getGitChangedFiles,
  INDEXED_AT_COMMIT_KEY,
  scanDirectory,
} from '../src/extraction';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

describe('include loader (codegraph.json)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-include-'));
    clearProjectConfigCache();
  });
  afterEach(() => {
    clearProjectConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const writeConfig = (obj: unknown) =>
    fs.writeFileSync(
      path.join(dir, 'codegraph.json'),
      typeof obj === 'string' ? obj : JSON.stringify(obj)
    );

  it('returns an empty list when there is no codegraph.json (the default)', () => {
    expect(loadIncludePatterns(dir)).toEqual([]);
  });

  it('loads a well-formed pattern array', () => {
    writeConfig({ include: ['Tools/', 'Local/**'] });
    expect(loadIncludePatterns(dir)).toEqual(['Tools/', 'Local/**']);
  });

  it('trims whitespace and drops blank / non-string entries', () => {
    writeConfig({ include: ['  Tools/  ', '', '   ', 42, null, 'Local/'] });
    expect(loadIncludePatterns(dir)).toEqual(['Tools/', 'Local/']);
  });

  it('ignores a non-array include value without throwing', () => {
    writeConfig({ include: 'Tools/' });
    expect(loadIncludePatterns(dir)).toEqual([]);
  });

  it('ignores malformed JSON without throwing', () => {
    writeConfig('{ not: valid json ');
    expect(loadIncludePatterns(dir)).toEqual([]);
  });

  it('coexists with extensions / includeIgnored / exclude in one file (shared single parse)', () => {
    writeConfig({
      extensions: { '.foo': 'typescript' },
      includeIgnored: ['pkgs/'],
      exclude: ['static/'],
      include: ['Tools/'],
    });
    expect(loadExtensionOverrides(dir)).toEqual({ '.foo': 'typescript' });
    expect(loadIncludeIgnoredPatterns(dir)).toEqual(['pkgs/']);
    expect(loadExcludePatterns(dir)).toEqual(['static/']);
    expect(loadIncludePatterns(dir)).toEqual(['Tools/']);
  });

  it('picks up a changed config (mtime-invalidated cache)', () => {
    writeConfig({ include: ['Tools/'] });
    expect(loadIncludePatterns(dir)).toEqual(['Tools/']);

    writeConfig({ include: ['Local/'] });
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'codegraph.json'), future, future);

    expect(loadIncludePatterns(dir)).toEqual(['Local/']);
  });

  it('drops the patterns again when the config file is removed', () => {
    writeConfig({ include: ['Tools/'] });
    expect(loadIncludePatterns(dir)).toEqual(['Tools/']);
    fs.rmSync(path.join(dir, 'codegraph.json'));
    expect(loadIncludePatterns(dir)).toEqual([]);
  });
});

describe('include behavior — scanDirectory force-indexes gitignored source', () => {
  let dir: string;
  const mk = (rel: string, content = 'export const x = 1;\n') => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const writeConfig = (obj: unknown) =>
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify(obj));
  const scan = () => scanDirectory(dir).map((f) => f.replace(/\\/g, '/'));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-include-scan-'));
    clearProjectConfigCache();
  });
  afterEach(() => {
    clearProjectConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });

  const gitInit = () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
    const env = {
      ...process.env,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_EMAIL: undefined,
      EMAIL: undefined,
      GIT_AUTHOR_NAME: 'fixture',
      GIT_COMMITTER_NAME: 'fixture',
    };
    execFileSync('git', ['-c', 'user.email=', 'commit', '-qm', 'x'], { cwd: dir, env });
    expect(git('log', '-1', '--format=%ae|%ce').trim() === '|').toBe(true);
  };

  it('indexes a .gitignored source dir when include opts it in (git path) — the core fix', () => {
    mk('app/main.ts');
    mk('Tools/gen.py', 'def gen():\n    return 1\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'Tools/\n'); // SVN-only source, kept out of Git
    gitInit(); // Tools/ is gitignored → NOT tracked

    // Sanity: without include the gitignored source is invisible.
    let files = scan();
    expect(files).toContain('app/main.ts');
    expect(files.some((f) => f.startsWith('Tools/'))).toBe(false);

    // With include the gitignored source is forced in, app code still there.
    writeConfig({ include: ['Tools/'] });
    clearProjectConfigCache();
    files = scan();
    expect(files).toContain('app/main.ts');
    expect(files).toContain('Tools/gen.py');
  });

  it('reports a gitignored indexed file as removed when a directory replaces it', async () => {
    const file = 'local/fees.ts';
    const absolute = path.join(dir, file);
    const original = 'export const fee = 1;\n';
    const nested = `${file}/nested.ts`;
    const excluded = `${file}/excluded.ts`;
    const noChanges = { added: [], modified: [], removed: [] };
    const noPending = { added: 0, modified: 0, removed: 0 };
    const strictStatus = () => {
      const run = spawnSync(process.execPath, [
        path.resolve(__dirname, '../dist/bin/codegraph.js'), 'status', dir, '--strict', '--json',
      ], {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1' },
      });
      if (run.error) throw run.error;
      return { code: run.status, pending: JSON.parse(run.stdout).pendingChanges };
    };

    mk('src/main.ts');
    mk(file, original);
    mk('.gitignore', '.codegraph/\nlocal/\n');
    writeConfig({ include: ['local/'], exclude: [excluded] });
    gitInit();
    expect(git('ls-files', '--', file)).toBe('');

    const cg = await CodeGraph.init(dir);
    try {
      expect((await cg.indexAll()).success).toBe(true);
      expect(cg.getFile(file)).not.toBeNull();

      // A matching committed stamp and empty dirty set enable the Git fast path.
      const commit = git('rev-parse', 'HEAD').trim();
      const { queries } = cg as unknown as { queries: { getMetadata(key: string): string | null } };
      expect(queries.getMetadata(INDEXED_AT_COMMIT_KEY)).toBe(commit);
      expect(JSON.parse(queries.getMetadata('indexed_dirty_paths') ?? 'null')).toEqual({ commit, paths: [] });
      expect(cg.getChangedFiles()).toEqual(noChanges);
      expect(strictStatus()).toEqual({ code: 0, pending: noPending });

      mk(file, 'export const updatedFee = 20;\n');
      expect(cg.getChangedFiles()).toEqual({ ...noChanges, modified: [file] });
      expect(strictStatus()).toEqual({ code: 1, pending: { ...noPending, modified: 1 } });

      fs.unlinkSync(absolute);
      const removed = { ...noChanges, removed: [file] };
      const strictRemoved = { code: 1, pending: { ...noPending, removed: 1 } };
      expect(cg.getChangedFiles()).toEqual(removed);
      expect(strictStatus()).toEqual(strictRemoved);

      fs.mkdirSync(absolute);
      expect(getGitChangedFiles(dir, commit)).toEqual({ added: [], modified: [], deleted: [] });
      expect({ changes: cg.getChangedFiles(), status: strictStatus() }).toEqual({
        changes: removed,
        status: strictRemoved,
      });

      mk(nested);
      mk(excluded);
      expect(cg.getChangedFiles()).toEqual({ ...removed, added: [nested] });
      expect(strictStatus()).toEqual({ code: 1, pending: { ...strictRemoved.pending, added: 1 } });

      fs.rmSync(absolute, { recursive: true });
      mk(file, original);
      expect(cg.getChangedFiles()).toEqual(noChanges);
      expect(strictStatus()).toEqual({ code: 0, pending: noPending });
    } finally {
      cg.destroy();
    }
  });

  it.each(['EACCES', 'EIO'])('keeps an indexed included file when its probe fails with %s', async (code) => {
    const file = 'local/fees.ts';
    const absolute = path.join(dir, file);
    mk('src/main.ts');
    mk(file);
    mk('.gitignore', '.codegraph/\nlocal/\n');
    writeConfig({ include: ['local/'] });
    gitInit();

    const cg = await CodeGraph.init(dir, { index: true });
    try {
      expect(cg.getFile(file)).not.toBeNull();
      const readdir = fs.readdirSync;
      const stat = fs.statSync;
      const exists = fs.existsSync;
      const failure = Object.assign(new Error('included path unavailable'), { code });
      vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
        if (args[0] === path.dirname(absolute)) throw failure;
        return readdir(...args);
      }) as typeof fs.readdirSync);
      const probe = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === absolute) throw failure;
        return stat(...args);
      }) as typeof fs.statSync);
      // existsSync folds access and I/O failures into a false answer.
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === absolute ? false : exists(p));

      expect(cg.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });
      expect(probe).toHaveBeenCalledWith(absolute, { throwIfNoEntry: false });
    } finally {
      vi.restoreAllMocks();
      cg.destroy();
    }
  });

  it('forces gitignored source in on the non-git filesystem-walk path too', () => {
    mk('app/main.ts');
    mk('Tools/gen.py', 'def gen():\n    return 1\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'Tools/\n');
    // No git init → scanDirectory falls back to the filesystem walk (which still
    // honours .gitignore), so Tools/ must be re-added by include.
    writeConfig({ include: ['Tools/'] });
    clearProjectConfigCache();
    const files = scan();
    expect(files).toContain('app/main.ts');
    expect(files).toContain('Tools/gen.py');
  });

  it('supports a recursive ** glob and nested dirs', () => {
    mk('src/a.ts');
    mk('Local/ts/a.ts');
    mk('Local/ts/nested/b.ts');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'Local/\n');
    gitInit();
    writeConfig({ include: ['Local/**'] });
    clearProjectConfigCache();
    const files = scan();
    expect(files).toContain('Local/ts/a.ts');
    expect(files).toContain('Local/ts/nested/b.ts');
  });

  it('lets an explicit exclude win over include', () => {
    mk('Tools/keep.py', 'def k():\n    return 1\n');
    mk('Tools/secret/drop.py', 'def d():\n    return 1\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'Tools/\n');
    gitInit();
    writeConfig({ include: ['Tools/'], exclude: ['Tools/secret/'] });
    clearProjectConfigCache();
    const files = scan();
    expect(files).toContain('Tools/keep.py');
    expect(files.some((f) => f.startsWith('Tools/secret/'))).toBe(false);
  });

  it('prunes an explicitly-excluded subtree under an included dir (a frontend own deps stay out)', () => {
    // The real-world case: an SVN-committed frontend is force-included, but its
    // own vendored deps live in a NON-default-named dir (`third_party/`) the
    // built-in ignore list does not cover, so it is excluded explicitly. The
    // whole subtree - nested files and all - must stay out, while sibling source
    // stays in.
    mk('Local/frontend/src/app.ts');
    mk('Local/frontend/src/util.ts');
    mk('Local/frontend/third_party/lib/a.ts');
    mk('Local/frontend/third_party/lib/nested/b.ts');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'Local/\n');
    gitInit();
    writeConfig({ include: ['Local/frontend/'], exclude: ['Local/frontend/third_party/'] });
    clearProjectConfigCache();
    const files = scan();
    expect(files).toContain('Local/frontend/src/app.ts');
    expect(files).toContain('Local/frontend/src/util.ts');
    expect(files.some((f) => f.startsWith('Local/frontend/third_party/'))).toBe(false);
  });

  it('never resurrects a built-in default-ignored dir (node_modules) via include', () => {
    mk('src/a.ts');
    mk('node_modules/pkg/index.js');
    gitInit();
    // Even explicitly opting node_modules in must not pull it into the graph.
    writeConfig({ include: ['node_modules/'] });
    clearProjectConfigCache();
    const files = scan();
    expect(files).toContain('src/a.ts');
    expect(files.some((f) => f.startsWith('node_modules/'))).toBe(false);
  });

  it('is a no-op with no include config (gitignored source stays out)', () => {
    mk('app/main.ts');
    mk('Tools/gen.py', 'def gen():\n    return 1\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'Tools/\n');
    gitInit();
    const files = scan();
    expect(files).toContain('app/main.ts');
    expect(files.some((f) => f.startsWith('Tools/'))).toBe(false);
  });
});

describe('include scope — buildScopeIgnore keeps included paths watchable', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-include-scope-'));
    clearProjectConfigCache();
    execFileSync('git', ['init', '-q'], { cwd: dir });
    fs.writeFileSync(path.join(dir, '.gitignore'), 'Tools/\nOther/\n');
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify({ include: ['Tools/'] }));
  });
  afterEach(() => {
    clearProjectConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not ignore an included file, nor the gitignored dir leading to it', () => {
    const scope = buildScopeIgnore(dir);
    // The included file and its (gitignored) directory are watchable.
    expect(scope.ignores('Tools/gen.py')).toBe(false);
    expect(scope.ignores('Tools/')).toBe(false);
    // A different gitignored dir that was NOT opted in stays ignored.
    expect(scope.ignores('Other/')).toBe(true);
    expect(scope.ignores('Other/x.py')).toBe(true);
  });

  it('still ignores everything when no include is configured', () => {
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify({}));
    clearProjectConfigCache();
    const scope = buildScopeIgnore(dir);
    expect(scope.ignores('Tools/gen.py')).toBe(true);
    expect(scope.ignores('Tools/')).toBe(true);
  });
});
