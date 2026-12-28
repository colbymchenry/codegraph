import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeGraph } from '../src';

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
const source = 'lib/core/value.ts';
const trackedSource = 'lib/core/tracked.ts';
const caller = 'caller.ts';

describe('full sync with incomplete Git listings', () => {
  let root: string;
  let graph: CodeGraph | undefined;

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function write(file: string, content: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  function outgoingCalls(indexed: CodeGraph, file: string, name: string): string[] {
    return indexed.getNodesInFile(file)
      .filter((node) => node.kind === 'function' && node.name === name)
      .flatMap((node) => indexed.getOutgoingEdges(node.id))
      .filter((edge) => edge.kind === 'calls')
      .map((edge) => indexed.getNode(edge.target)!.name).sort();
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-git-access-sync-')));
    git('init', '-q');
    write(caller, "import { value } from './lib/core/value';\nexport function invoke() { return value(); }");
    write(trackedSource, 'export function original() { return 1; }');
    git('add', '--', caller, trackedSource);
    write(source, "import { original } from './tracked';\nexport function value() { return original(); }");
  });

  afterEach(() => {
    graph?.close();
    graph = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('removes normally omitted files that were deleted or became ignored', async () => {
    const ignored = 'lib/core/ignored.ts';
    const deleted = 'lib/core/deleted.ts';
    write(ignored, 'export const ignored = 1;');
    write(deleted, 'export const deleted = 2;');
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(ignored)).toBeTruthy();
    expect(indexed.getFile(deleted)).toBeTruthy();

    write('lib/core/.gitignore', 'ignored.ts\n');
    fs.unlinkSync(path.join(root, deleted));
    const result = await indexed.sync();
    expect(result.removedFilePaths?.sort()).toEqual([deleted, ignored]);
    expect(result.permissionDeniedPaths ?? []).toEqual([]);
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);
  });

  it('removes an unstaged deletion without retrying the missing file', async () => {
    git('add', '--', source);
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(source)).toBeTruthy();
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);

    fs.unlinkSync(path.join(root, source));
    expect(git('ls-files', '-z', '--cached').split('\0')).toContain(source);
    expect(git('ls-files', '-z', '--deleted').split('\0')).toContain(source);
    expect(indexed.getChangedFiles()).toEqual({ added: [], modified: [], removed: [source] });

    const removed = await indexed.sync();
    expect(removed).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 1 });
    expect(removed.removedFilePaths).toEqual([source]);
    expect.soft(removed.failedFilePaths ?? []).toEqual([]);
    expect(removed.permissionDeniedPaths ?? []).toEqual([]);
    expect(indexed.getFile(source)).toBeFalsy();
    expect(indexed.getNodesInFile(source)).toEqual([]);
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual([]);
    expect(indexed.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });

    const unchanged = await indexed.sync();
    expect(unchanged).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect.soft(unchanged.failedFilePaths ?? []).toEqual([]);
    expect(indexed.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });

    write(source, 'export function value() { return 42; }');
    expect(indexed.getChangedFiles()).toEqual({ added: [source], modified: [], removed: [] });
    const restored = await indexed.sync();
    expect(restored).toMatchObject({ filesAdded: 1, filesModified: 0, filesRemoved: 0 });
    expect(restored.failedFilePaths ?? []).toEqual([]);
    expect(indexed.getFile(source)).toBeTruthy();
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);
  });

  it.runIf(canDenyAccess)('applies confirmed deletions and exclusions during an incomplete listing', async () => {
    const ignored = 'lib/core/:ignored.ts';
    const deleted = 'lib/core/deleted.ts';
    const replaced = 'lib/core/replaced.ts';
    const excluded = 'lib/core/excluded.ts';
    for (const file of [ignored, deleted, replaced, excluded]) write(file, 'export const control = 1;');
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    for (const file of [ignored, deleted, replaced, excluded]) expect(indexed.getFile(file)).toBeTruthy();

    // These rules are readable by path even after Git can no longer list lib/.
    write('lib/core/.gitignore', ':ignored.ts\n');
    write('codegraph.json', JSON.stringify({ exclude: [excluded] }));
    fs.unlinkSync(path.join(root, deleted));
    fs.unlinkSync(path.join(root, replaced));
    fs.mkdirSync(path.join(root, replaced));
    const dir = path.join(root, 'lib');
    fs.chmodSync(dir, 0o111);
    try {
      const result = await indexed.sync();
      expect(result.removedFilePaths?.sort()).toEqual([ignored, deleted, excluded, replaced].sort());
      expect(result.permissionDeniedPaths ?? []).toEqual(['lib']);
      expect(indexed.getFile(source)).toBeTruthy();
      expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it.runIf(canDenyAccess)('checks ignore patterns in the embedded repo that owns the files', async () => {
    const keep = 'packages/nested/src/keep.ts';
    const ignored = 'packages/nested/src/ignored.ts';
    write(keep, 'export const keep = 1;');
    write(ignored, 'export const ignored = 2;');
    git('-C', 'packages/nested', 'init', '-q');
    write('.gitignore', '/packages/nested/src/keep.ts\n');
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(keep)).toBeTruthy();
    expect(indexed.getFile(ignored)).toBeTruthy();

    write('packages/nested/src/.gitignore', 'ignored.ts\n');
    const dir = path.join(root, 'packages/nested/src');
    fs.chmodSync(dir, 0o111);
    try {
      const result = await indexed.sync();
      expect(result.removedFilePaths).toEqual([ignored]);
      expect(result.permissionDeniedPaths ?? []).toEqual(['packages/nested/src']);
      expect(indexed.getFile(keep)).toBeTruthy();
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it.runIf(canDenyAccess).each([0o111, 0o444])('removes files under a confirmed ignored directory with mode %i', async (mode) => {
    const file = 'hidden/value.ts';
    write(file, 'export function hiddenValue() { return 1; }');
    write(caller, "import { hiddenValue } from './hidden/value';\nexport function invoke() { return hiddenValue(); }");
    const dir = path.join(root, 'hidden');
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(file)).toBeTruthy();
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['hiddenValue']);

    write('.gitignore', '/hidden/\n');
    fs.chmodSync(dir, mode);
    try {
      expect(git('ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory').split('\0')).toContain('hidden/');
      expect(git('check-ignore', '--', 'hidden/').trim()).toBe('hidden/');
      const result = await indexed.sync();
      expect.soft(result.removedFilePaths ?? []).toContain(file);
      expect.soft(indexed.getFile(file)).toBeFalsy();
      expect.soft(outgoingCalls(indexed, caller, 'invoke')).toEqual([]);
    } finally {
      fs.chmodSync(dir, 0o755);
    }

    const recovered = await indexed.sync();
    expect(recovered).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(indexed.getFile(file)).toBeFalsy();
  });

  it.runIf(canDenyAccess)('confirms an ignored denied directory that also has tracked files', async () => {
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(source)).toBeTruthy();
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);

    write('.gitignore', '/lib/\n');
    const dir = path.join(root, 'lib');
    fs.chmodSync(dir, 0o444);
    try {
      expect(git('ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory').split('\0')).not.toContain('lib/');
      expect(git('ls-files', '-z', '--cached').split('\0')).toContain(trackedSource);
      expect(git('check-ignore', '--no-index', '--', 'lib/').trim()).toBe('lib/');
      const result = await indexed.sync();
      expect.soft(result.removedFilePaths ?? []).toContain(source);
      expect.soft(indexed.getFile(source)).toBeFalsy();
      expect.soft(outgoingCalls(indexed, caller, 'invoke')).toEqual([]);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    const recovered = await indexed.sync();
    expect(recovered).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(indexed.getFile(source)).toBeFalsy();
  });

  it.runIf(canDenyAccess).each(['include', 'includeIgnored'])('honors %s under a confirmed ignored directory', async (option) => {
    const inner = 'hidden/inner';
    const file = `${inner}/value.ts`;
    write(file, 'export const kept = 1;');
    if (option === 'includeIgnored') git('-C', inner, 'init', '-q');
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(file)).toBeTruthy();

    write('.gitignore', '/hidden/\n');
    write('codegraph.json', JSON.stringify({ [option]: [option === 'include' ? `/${file}` : `/${inner}/`] }));
    const dir = path.join(root, 'hidden');
    fs.chmodSync(dir, 0o444);
    try {
      expect(git('ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory').split('\0')).toContain('hidden/');
      expect(git('check-ignore', '--', 'hidden/').trim()).toBe('hidden/');
      const result = await indexed.sync();
      expect(result.removedFilePaths ?? []).not.toContain(file);
      expect((result.permissionDeniedPaths ?? []).some((denied) => denied === 'hidden' || denied === inner)).toBe(true);
      expect(indexed.getFile(file)).toBeTruthy();
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    const recovered = await indexed.sync();
    expect(recovered).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(indexed.getFile(file)).toBeTruthy();
  });

  it.runIf(canDenyAccess).each([0o111, 0o444])('handles an omitted embedded repo with parent mode %i', async (mode) => {
    const inner = 'packages/inner';
    const eligible = `${inner}/eligible.ts`;
    const ignored = `${inner}/skip.ts`;
    const untouched = `${inner}/untouched.ts`;
    const excluded = `${inner}/excluded.ts`;
    write(eligible, 'export function eligible() { return 5; }');
    write(ignored, 'export const skip = 8;');
    write(untouched, 'export const untouched = 2;');
    write(excluded, 'export const excluded = 3;');
    git('-C', inner, 'init', '-q');
    write('.gitignore', `/${eligible}\n`);
    write(caller, "import { eligible } from './packages/inner/eligible';\nexport function invoke() { return eligible(); }");
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    for (const file of [eligible, ignored, untouched, excluded]) expect(indexed.getFile(file)).toBeTruthy();
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['eligible']);

    write(`${inner}/.git/info/exclude`, '/skip.ts\n');
    const dir = path.join(root, 'packages');
    write('codegraph.json', JSON.stringify({ exclude: [excluded] }));
    const canSearch = mode === 0o111;
    fs.chmodSync(dir, mode);
    try {
      expect(git('ls-files', '-z', '-o', '--exclude-standard').split('\0')).not.toContain(`${inner}/`);
      const marker = path.join(root, inner, '.git');
      if (canSearch) {
        expect(fs.statSync(marker).isDirectory()).toBe(true);
        const innerFiles = git('-C', inner, 'ls-files', '-z', '-o', '--exclude-standard').split('\0').filter(Boolean);
        expect(innerFiles).toEqual(['eligible.ts', 'excluded.ts', 'untouched.ts']);
      } else {
        expect(() => fs.statSync(marker)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      }
      const result = await indexed.sync();
      expect.soft(result.removedFilePaths?.sort()).toEqual(canSearch ? [excluded, ignored] : [excluded]);
      expect.soft(result.permissionDeniedPaths ?? []).toEqual(['packages']);
      expect.soft(indexed.getFile(eligible)).toBeTruthy();
      expect.soft(Boolean(indexed.getFile(ignored))).toBe(!canSearch);
      expect.soft(indexed.getFile(excluded)).toBeFalsy();
      expect.soft(indexed.getFile(untouched)).toBeTruthy();
      expect.soft(outgoingCalls(indexed, caller, 'invoke')).toEqual(['eligible']);
    } finally {
      fs.chmodSync(dir, 0o755);
    }

    const recovered = await indexed.sync();
    expect(recovered).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: canSearch ? 0 : 1 });
    expect(recovered.removedFilePaths ?? []).toEqual(canSearch ? [] : [ignored]);
    expect(indexed.getFile(ignored)).toBeFalsy();
    expect(recovered.permissionDeniedPaths ?? []).toEqual([]);
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['eligible']);
  });

  it.runIf(canDenyAccess).each([false, true])('honors includeIgnored=%s for a hidden embedded repo', async (optIn) => {
    const inner = 'packages/inner';
    const member = `${inner}/member.ts`;
    write(member, 'export const member = 1;');
    git('-C', inner, 'init', '-q');
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(member)).toBeTruthy();

    write('packages/.gitignore', '/inner/\n');
    if (optIn) write('codegraph.json', JSON.stringify({ includeIgnored: [`/${inner}/`] }));
    const dir = path.join(root, 'packages');
    fs.chmodSync(dir, 0o111);
    try {
      expect(git('ls-files', '-z', '-o', '--exclude-standard').split('\0')).not.toContain(`${inner}/`);
      const result = await indexed.sync();
      expect(result.removedFilePaths ?? []).toEqual(optIn ? [] : [member]);
      expect(Boolean(indexed.getFile(member))).toBe(optIn);
      if (optIn) expect(result.permissionDeniedPaths ?? []).toEqual(['packages']);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it.runIf(canDenyAccess)('drops an embedded repo replaced by a linked worktree during a denial', async () => {
    const inner = 'packages/inner';
    const member = `${inner}/member.ts`;
    write(member, 'export const member = 1;');
    git('-C', inner, 'init', '-q');
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    expect(indexed.getFile(member)).toBeTruthy();

    const worktreeGitDir = path.join(root, '.git', 'worktrees');
    fs.mkdirSync(worktreeGitDir);
    fs.renameSync(path.join(root, inner, '.git'), path.join(worktreeGitDir, 'inner'));
    write(`${inner}/.git`, 'gitdir: ../../.git/worktrees/inner\n');
    const dir = path.join(root, 'packages');
    fs.chmodSync(dir, 0o111);
    try {
      const result = await indexed.sync();
      expect(result.removedFilePaths).toEqual([member]);
      expect(indexed.getFile(member)).toBeFalsy();
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it.runIf(canDenyAccess).each([0o111, 0o444])('keeps an omitted untracked file and its calls with directory mode %i', async (mode) => {
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    const originalFile = indexed.getFile(source);
    expect(originalFile?.path).toBe(source);
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);
    expect(outgoingCalls(indexed, source, 'value')).toEqual(['original']);

    const dir = path.join(root, 'lib');
    fs.chmodSync(dir, mode);
    try {
      expect(git('ls-files', '-z', '-o', '--exclude-standard').split('\0')).not.toContain(source);
      for (const pass of [1, 2]) {
        const result = await indexed.sync();
        expect.soft(result.removedFilePaths ?? [], `removed paths on pass ${pass}`).not.toContain(source);
        expect.soft(indexed.getFile(source)).toEqual(originalFile);
        expect.soft(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);
        expect.soft(outgoingCalls(indexed, source, 'value')).toEqual(['original']);
        expect.soft(result.permissionDeniedPaths ?? []).toContain('lib');
      }
    } finally {
      fs.chmodSync(dir, 0o755);
    }

    write(source, 'export function value() { return 42; }');
    const recovered = await indexed.sync();
    expect.soft(recovered.changedFilePaths).toContain(source);
    expect(recovered.permissionDeniedPaths ?? []).toEqual([]);
    expect(outgoingCalls(indexed, caller, 'invoke')).toEqual(['value']);
    expect(outgoingCalls(indexed, source, 'value')).toEqual([]);
  });
});
