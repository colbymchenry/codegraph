import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeGraph } from '../src';

const caller = 'caller.ts';
const policy = 'lib/policy.ts';
const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('full sync when a tracked source file becomes a directory', () => {
  let root: string;
  let graph: CodeGraph;

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function calledFunctions(): string[] {
    return graph.getNodesInFile(caller)
      .filter((node) => node.kind === 'function' && node.name === 'trigger')
      .flatMap((node) => graph.getOutgoingEdges(node.id))
      .filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target)!.name);
  }

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-git-directory-replacement-')));
    git('init', '-q');
    fs.mkdirSync(path.join(root, 'lib'));
    fs.writeFileSync(path.join(root, policy), 'export function score() { return 1; }');
    fs.writeFileSync(path.join(root, caller), "import { score } from './lib/policy';\nexport function trigger() { return score(); }");
    git('add', '--', caller, policy);
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(graph.getStats().fileCount).toBe(2);
    expect(calledFunctions()).toEqual(['score']);
  });

  afterEach(() => {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('removes stale graph data, indexes nested source, and restores a recreated file', async () => {
    const fullPath = path.join(root, policy);
    fs.unlinkSync(fullPath);
    fs.mkdirSync(fullPath);
    expect(git('ls-files', '-z', '--cached').split('\0')).toContain(policy);
    expect.soft(graph.getChangedFiles()).toEqual({ added: [], modified: [], removed: [policy] });

    const removed = await graph.sync();
    expect.soft(removed.filesRemoved).toBe(1);
    expect.soft(removed.removedFilePaths).toEqual([policy]);
    expect.soft(removed.failedFilePaths ?? []).toEqual([]);
    expect.soft(removed.permissionDeniedPaths ?? []).toEqual([]);
    expect.soft(graph.getFile(policy)).toBeNull();
    expect.soft(graph.getStats().fileCount).toBe(1);
    expect.soft(graph.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });
    expect.soft(calledFunctions()).toEqual([]);

    const repeated = await graph.sync();
    expect.soft(repeated).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect.soft(repeated.failedFilePaths ?? []).toEqual([]);
    expect.soft(calledFunctions()).toEqual([]);

    const nested = `${policy}/nested.ts`;
    fs.writeFileSync(path.join(root, nested), 'export function nestedScore() { return 2; }');
    const added = await graph.sync();
    expect.soft(added).toMatchObject({ filesAdded: 1, filesModified: 0, filesRemoved: 0 });
    expect.soft(added.failedFilePaths ?? []).toEqual([]);
    expect.soft(graph.getNodesInFile(nested).map((node) => node.name)).toContain('nestedScore');
    expect.soft(graph.getFile(policy)).toBeNull();
    expect.soft(calledFunctions()).toEqual([]);

    fs.unlinkSync(path.join(root, nested));
    fs.rmdirSync(fullPath);
    fs.writeFileSync(fullPath, 'export function score() { return 123; }');

    const recreated = await graph.sync();
    expect(recreated).toMatchObject({ filesAdded: 1, filesRemoved: 1, removedFilePaths: [nested] });
    expect(recreated.failedFilePaths ?? []).toEqual([]);
    expect(graph.getFile(policy)).toBeTruthy();
    expect(graph.getFile(nested)).toBeNull();
    expect(calledFunctions()).toEqual(['score']);
  });

  it.runIf(process.platform !== 'win32')('checks the file type even if size and modification time match', async () => {
    const replacement = path.join(root, 'replacement');
    fs.mkdirSync(replacement);
    fs.writeFileSync(path.join(replacement, 'padding-for-filesystems-with-small-directories.keep'), '');
    const fullPath = path.join(root, policy);
    const source = 'export function score() {}';
    const date = new Date('2026-01-02T00:00:00Z');
    fs.writeFileSync(fullPath, source.padEnd(fs.statSync(replacement).size));
    fs.utimesSync(fullPath, date, date);
    expect((await graph.sync()).filesModified).toBe(1);

    fs.unlinkSync(fullPath);
    fs.renameSync(replacement, fullPath);
    fs.utimesSync(fullPath, date, date);
    const directory = fs.statSync(fullPath);
    expect(directory.size).toBe(graph.getFile(policy)?.size);
    expect(Math.floor(directory.mtimeMs)).toBe(Math.floor(graph.getFile(policy)!.modifiedAt));

    expect((await graph.sync()).removedFilePaths).toEqual([policy]);
    expect(calledFunctions()).toEqual([]);
  });

  async function indexShopifyTemplate() {
    const layout = path.join(root, 'layout');
    const template = 'templates/index.json';
    const section = 'sections/hero.liquid';
    for (const folder of ['layout', 'templates', 'sections']) fs.mkdirSync(path.join(root, folder));
    fs.writeFileSync(path.join(layout, 'theme.liquid'), '{{ content_for_layout }}');
    const content = '{"sections":{"main":{"type":"hero"}}}';
    fs.writeFileSync(path.join(root, template), content);
    fs.writeFileSync(path.join(root, section), '<p>Hero</p>');
    git('add', '--', 'layout/theme.liquid', template, section);

    await graph.sync();
    expect(graph.getFile(template)?.language).toBe('liquid');
    expect(graph.getFileDependents(section)).toContain(template);
    return { layout, template, section, content };
  }

  it('clears the owner of an unstaged Shopify template deletion until restoration', async () => {
    const { template, section, content } = await indexShopifyTemplate();
    const owner = () => graph['queries'].getShopifyJsonOwners().get(template);
    expect(owner()).toBe('');

    const fullPath = path.join(root, template);
    fs.unlinkSync(fullPath);
    expect(git('ls-files', '-z', '--deleted').split('\0')).toContain(template);

    const removed = await graph.sync();
    expect(removed.removedFilePaths).toEqual([template]);
    expect(removed.failedFilePaths ?? []).toEqual([]);
    expect(graph.getFile(template)).toBeNull();
    expect(graph.getFileDependents(section)).not.toContain(template);
    expect.soft(owner()).toBeUndefined();

    const repeated = await graph.sync();
    expect(repeated).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(repeated.failedFilePaths ?? []).toEqual([]);
    expect.soft(owner()).toBeUndefined();

    fs.writeFileSync(fullPath, content);
    const restored = await graph.sync();
    expect(restored.filesAdded).toBe(1);
    expect(restored.failedFilePaths ?? []).toEqual([]);
    expect(owner()).toBe('');
    expect(graph.getFileDependents(section)).toContain(template);
  });

  it.each([
    { override: false, denied: false },
    { override: true, denied: false },
    ...(canDenyAccess ? [{ override: false, denied: true }, { override: true, denied: true }] : []),
  ])('removes a Shopify template replaced by a directory (Liquid override: $override, marker inaccessible: $denied)', async ({ override, denied }) => {
    if (override) {
      fs.writeFileSync(path.join(root, 'codegraph.json'), JSON.stringify({ extensions: { '.json': 'liquid' }, exclude: ['codegraph.json'] }));
    }
    const { layout, template, section } = await indexShopifyTemplate();
    const ownsTemplate = () => graph['queries'].getShopifyJsonOwners().has(template);
    expect(ownsTemplate()).toBe(true);
    const fullPath = path.join(root, template);
    fs.unlinkSync(fullPath);
    fs.mkdirSync(fullPath);
    if (denied) fs.chmodSync(layout, 0o000);
    try {
      if (denied) expect(() => fs.statSync(path.join(layout, 'theme.liquid'))).toThrow(expect.objectContaining({ code: 'EACCES' }));
      const removed = await graph.sync();
      expect.soft(removed.removedFilePaths ?? []).toEqual([template]);
      expect.soft(removed.failedFilePaths ?? []).not.toContain(template);
      if (denied) expect.soft(removed.permissionDeniedPaths ?? []).toContain('layout/theme.liquid');
      expect.soft(graph.getFile(template)).toBeNull();
      expect(graph.getFileDependents(section)).not.toContain(template);
      expect.soft(ownsTemplate()).toBe(false);
      await graph.sync();
      expect(ownsTemplate()).toBe(false);
    } finally {
      if (denied) fs.chmodSync(layout, 0o755);
    }
  });

  it.runIf(canDenyAccess)('preserves an unreadable regular file and its graph links', async () => {
    const fullPath = path.join(root, policy);
    fs.writeFileSync(fullPath, 'export function updatedScore() { return 2; }');
    fs.chmodSync(fullPath, 0o000);
    try {
      const blocked = await graph.sync();
      expect(blocked.filesRemoved).toBe(0);
      expect(blocked.failedFilePaths ?? []).toContain(policy);
      expect(blocked.permissionDeniedPaths ?? []).toContain(policy);
      expect(graph.getFile(policy)).toBeTruthy();
      expect(calledFunctions()).toEqual(['score']);
    } finally {
      fs.chmodSync(fullPath, 0o644);
    }

    const recovered = await graph.sync();
    expect(recovered.filesModified).toBe(1);
    expect(recovered.failedFilePaths ?? []).toEqual([]);
    expect(recovered.permissionDeniedPaths ?? []).toEqual([]);
    expect(calledFunctions()).toEqual([]);
  });
});
