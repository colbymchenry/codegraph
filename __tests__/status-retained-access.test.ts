import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const source = 'src/value.ts';
const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('Git status for indexed source retained after incomplete access', () => {
  let root: string;
  let graph: CodeGraph | undefined;

  function git(...args: string[]): string {
    const env = { ...process.env };
    delete env.GIT_AUTHOR_EMAIL;
    delete env.GIT_COMMITTER_EMAIL;
    return execFileSync('git', ['-c', 'user.email=', '-c', 'user.name=fixture', ...args], {
      cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  function expectRecordedRetry(indexed: CodeGraph): void {
    expect(JSON.parse(indexed['queries'].getMetadata('indexed_dirty_paths') ?? 'null')).toEqual({
      commit: git('rev-parse', 'HEAD').trim(),
      paths: [source],
    });
  }

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-retained-')));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, source), 'export const value = 1;\n');
    fs.writeFileSync(path.join(root, '.gitignore'), '.codegraph/\n');
    git('init', '-q');
    git('add', '--', '.gitignore', source);
    for (const identity of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
      expect(git('var', identity).startsWith('fixture <> ')).toBe(true);
    }
    git('commit', '-qm', 'base');
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(graph.getFile(source)).toBeTruthy();
    expect(git('status', '--porcelain')).toBe('');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph?.close();
    graph = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['EACCES', 'EIO'])('keeps a recorded retry out of removals after %s', async (code) => {
    const indexed = graph!;
    const fullPath = path.join(root, source);
    const previous = indexed.getFile(source);
    const stat = fs.statSync;
    const exists = fs.existsSync;
    const fault = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === fullPath) throw Object.assign(new Error('stat failed'), { code });
      return stat(...args);
    }) as typeof fs.statSync);
    const hidden = vi.spyOn(fs, 'existsSync').mockImplementation((file) => file === fullPath ? false : exists(file));

    const incomplete = await indexed.sync({ paths: [source] });
    expect(incomplete.failedFilePaths).toEqual([source]);
    expect(incomplete.filesRemoved).toBe(0);
    expect(indexed.getFile(source)).toEqual(previous);
    expectRecordedRetry(indexed);
    expect(git('status', '--porcelain')).toBe('');
    expect.soft(indexed.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });

    fault.mockRestore();
    hidden.mockRestore();
    fs.writeFileSync(fullPath, 'export const updated = 20;\n');
    expect(indexed.getChangedFiles()).toEqual({ added: [], modified: [source], removed: [] });

    const config = path.join(root, 'codegraph.json');
    fs.writeFileSync(config, JSON.stringify({ exclude: [source] }));
    expect(indexed.getChangedFiles()).toEqual({ added: [], modified: [], removed: [source] });

    fs.unlinkSync(config);
    fs.unlinkSync(fullPath);
    expect(indexed.getChangedFiles()).toEqual({ added: [], modified: [], removed: [source] });
  });

  it.runIf(canDenyAccess)('keeps a tracked file out of removals under a chmod 000 parent', async () => {
    const indexed = graph!;
    const parent = path.join(root, 'src');
    const fullPath = path.join(root, source);
    const previous = indexed.getFile(source);
    const mode = fs.statSync(parent).mode;
    fs.chmodSync(parent, 0o000);
    try {
      expect(() => fs.statSync(fullPath)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(fs.existsSync(fullPath)).toBe(false);
      const incomplete = await indexed.sync();
      expect(incomplete.failedFilePaths).toContain(source);
      expect(incomplete.filesRemoved).toBe(0);
      expect(indexed.getFile(source)).toEqual(previous);
      expectRecordedRetry(indexed);
      expect(indexed.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });
    } finally {
      fs.chmodSync(parent, mode);
    }
  });
});
