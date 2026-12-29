import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
const unchanged = { added: [], modified: [], removed: [] };

describe('status for unreadable directories in a non-Git project', () => {
  let root: string;
  let graph: CodeGraph;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-scan-unreadable-')));
    graph = CodeGraph.initSync(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  it.runIf(canDenyAccess)('leaves a file retained by sync out of removals until access returns', async () => {
    const retained = 'hidden/source.ts';
    write(retained, 'export const hidden = 1;');
    write('hidden-sibling/source.ts', 'export const sibling = 2;');
    write('deleted.ts', 'export const deleted = 3;');
    expect((await graph.indexAll()).success).toBe(true);
    const indexed = graph.getFile(retained);
    expect(indexed).toBeDefined();

    const dir = path.join(root, 'hidden');
    const mode = fs.statSync(dir).mode & 0o777;
    fs.chmodSync(dir, 0o000);
    try {
      expect(() => fs.statSync(path.join(root, retained))).toThrow(expect.objectContaining({ code: 'EACCES' }));
      const sync = await graph.sync();
      expect(sync.failedFilePaths).toContain(retained);
      expect(graph.getFile(retained)).toEqual(indexed);
      expect.soft(graph.getChangedFiles()).toEqual(unchanged);

      write('hidden-sibling/source.ts', 'export const sibling = 20;');
      write('added.ts', 'export const added = 4;');
      fs.unlinkSync(path.join(root, 'deleted.ts'));
      expect.soft(graph.getChangedFiles()).toEqual({
        added: ['added.ts'],
        modified: ['hidden-sibling/source.ts'],
        removed: ['deleted.ts'],
      });
    } finally {
      fs.chmodSync(dir, mode);
    }

    expect(graph.getChangedFiles().modified).toEqual(['hidden-sibling/source.ts']);
    write(retained, 'export const hidden = 10;');
    expect(graph.getChangedFiles().modified.sort()).toEqual([retained, 'hidden-sibling/source.ts'].sort());
    fs.unlinkSync(path.join(root, retained));
    expect(graph.getChangedFiles().removed.sort()).toEqual(['deleted.ts', retained]);
  });

  it.runIf(canDenyAccess)('retains a template when its directory and theme marker are both inaccessible', async () => {
    const template = 'store/templates/page.json';
    const marker = 'store/layout/theme.liquid';
    write(template, '{"sections":{"main":{"type":"hero"}}}');
    write(marker, '{{ content_for_layout }}');
    expect((await graph.indexAll()).success).toBe(true);
    expect(graph.getFile(template)?.language).toBe('liquid');

    const dir = path.join(root, 'store');
    const mode = fs.statSync(dir).mode & 0o777;
    fs.chmodSync(dir, 0o000);
    try {
      const sync = await graph.sync();
      expect(sync.failedFilePaths).toContain(template);
      expect(graph.getFile(template)?.language).toBe('liquid');
      expect(graph.getChangedFiles()).toEqual(unchanged);
    } finally {
      fs.chmodSync(dir, mode);
    }

    expect(graph.getChangedFiles()).toEqual(unchanged);
    fs.unlinkSync(path.join(root, template));
    expect(graph.getChangedFiles()).toEqual({ ...unchanged, removed: [template] });
  });

  it('checks eligibility and true removal when listing a searchable directory returns EPERM', async () => {
    const retained = 'hidden/nested/keep.ts';
    const included = 'hidden/nested/forced.ts';
    const ignored = 'hidden/nested/ignored.ts';
    const excluded = 'hidden/excluded.ts';
    const deleted = 'hidden/deleted.ts';
    const replaced = 'hidden/replaced.ts';
    const unsupported = 'hidden/custom.source';
    write('codegraph.json', JSON.stringify({ extensions: { '.source': 'typescript' } }));
    for (const file of [retained, included, ignored, excluded, deleted, replaced, unsupported]) {
      write(file, 'export const present = 1;');
    }
    expect((await graph.indexAll()).success).toBe(true);
    expect(graph.getChangedFiles()).toEqual(unchanged);
    for (const file of [retained, included, ignored, excluded, deleted, replaced, unsupported]) {
      expect(graph.getFile(file)?.path).toBe(file);
    }

    write('hidden/nested/.gitignore', 'ignored.ts\nforced.ts\n');
    write('codegraph.json', JSON.stringify({ include: ['hidden/**/forced.ts'], exclude: [excluded] }));
    fs.unlinkSync(path.join(root, deleted));
    fs.unlinkSync(path.join(root, replaced));
    fs.mkdirSync(path.join(root, replaced));
    const readdir = fs.readdirSync;
    const denied = vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] === path.join(root, 'hidden')) {
        throw Object.assign(new Error('Directory listing denied'), { code: 'EPERM' });
      }
      return readdir(...args);
    }) as typeof fs.readdirSync);

    const removed = [deleted, excluded, ignored, replaced, unsupported].sort();
    const changes = graph.getChangedFiles();
    expect.soft({ ...changes, removed: changes.removed.sort() }).toEqual({ ...unchanged, removed });
    const sync = await graph.sync();
    expect(sync.removedFilePaths?.sort()).toEqual(removed);
    expect(sync.failedFilePaths?.sort()).toEqual([included, retained].sort());
    expect.soft(graph.getChangedFiles()).toEqual(unchanged);

    denied.mockRestore();
    write(included, 'export const present = 2;');
    expect(graph.getChangedFiles()).toEqual({ ...unchanged, modified: [included] });
  });
});
