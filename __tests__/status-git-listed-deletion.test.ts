import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const unchanged = { added: [], modified: [], removed: [] };
const source = 'lib/source.ts';
const group = 'sections/header-group.json';
const sibling = 'lib/sibling.ts';
const unindexed = 'new.ts';

describe('full status for files Git still lists after deletion', () => {
  let root: string;
  let graph: CodeGraph;

  function write(file: string, contents: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, contents);
  }

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  }

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-git-listed-')));
    graph = CodeGraph.initSync(root);
    write(source, 'export const original = 1;\n');
    write(sibling, 'export const sibling = 2;\n');
    write('layout/theme.liquid', '{{ content_for_layout }}\n');
    write('config/settings_schema.json', '[]\n');
    write(group, '{"sections":{"main":{"type":"hero"}},"order":["main"]}\n');
    expect((await graph.indexAll()).success).toBe(true);
    expect(graph.getFile(source)?.language).toBe('typescript');
    expect(graph.getFile(sibling)?.path).toBe(sibling);
    expect(graph.getFile(group)?.language).toBe('liquid');

    // Without an indexed Git commit, status uses the full scan.
    git('init', '-q');
    write(unindexed, 'export const fresh = 3;\n');
    git('add', '--', source, sibling, group, unindexed);
    fs.unlinkSync(path.join(root, unindexed));
    expect(graph.getFile(unindexed)).toBeFalsy();
    expect(graph.getChangedFiles()).toEqual(unchanged);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([source, group])('reports only the indexed deletion of %s until restored', (file) => {
    const fullPath = path.join(root, file);
    const original = fs.readFileSync(fullPath);
    fs.unlinkSync(fullPath);
    expect(git('ls-files', '-z', '-s', '-t').split('\0').filter(Boolean)
      .map(entry => entry.split('\t')[1])).toEqual(expect.arrayContaining([file, unindexed]));
    expect(graph.getChangedFiles()).toEqual({ ...unchanged, removed: [file] });

    fs.writeFileSync(fullPath, original);
    expect(graph.getChangedFiles()).toEqual(unchanged);
  });

  it('reports a listed section when its parent directory becomes a file', () => {
    fs.unlinkSync(path.join(root, group));
    fs.rmdirSync(path.join(root, 'sections'));
    write('sections', 'no longer a directory');
    expect(graph.getChangedFiles()).toEqual({ ...unchanged, removed: [group] });
  });

  it.each(['EACCES', 'EIO'])('keeps a listed source when opening it fails with %s', (code) => {
    const fullPath = path.join(root, source);
    const open = fs.openSync;
    const read = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === fullPath) throw Object.assign(new Error('read failed'), { code });
      return open(file, flags, mode);
    });
    expect(graph.getChangedFiles()).toEqual(unchanged);
    expect(read).toHaveBeenCalledWith(fullPath, 'r');
  });
});
