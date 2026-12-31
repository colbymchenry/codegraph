import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>() }));
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
const unchanged = { added: [], modified: [], removed: [] };

describe('full status when Git omits an unreadable directory', () => {
  let root: string;
  let graph: CodeGraph;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-git-omitted-')));
    graph = CodeGraph.initSync(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content = 'export const original = 1;'): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  function changeConfig(config: object): void {
    write('codegraph.json', JSON.stringify(config));
    // Force config cache invalidation even on filesystems with coarse timestamps.
    const later = new Date(Date.now() + 4_000);
    fs.utimesSync(path.join(root, 'codegraph.json'), later, later);
  }

  async function index(files: string[]): Promise<void> {
    expect((await graph.indexAll()).success).toBe(true);
    for (const file of files) expect(graph.getFile(file)?.path).toBe(file);
    // Index before creating the repository so there is no Git state for
    // the fast path. Full status will use Git's untracked listing.
    childProcess.execFileSync('git', ['init', '-q'], { cwd: root });
    expect(graph.getChangedFiles()).toEqual(unchanged);
  }

  function denyListing(directory: string, mode: number, check: () => void): void {
    const dir = path.join(root, directory);
    const original = fs.statSync(dir).mode & 0o777;
    fs.chmodSync(dir, mode);
    try {
      expect(() => fs.readdirSync(dir)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      const listing = childProcess.execFileSync('git', ['ls-files', '-z', '-o', '--exclude-standard'], {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).split('\0');
      expect(listing.some(file => file.startsWith(directory + '/'))).toBe(false);
      check();
    } finally {
      fs.chmodSync(dir, original);
    }
  }

  it('retains an omitted source when opening its directory returns EPERM', async () => {
    const keep = 'hidden/keep.ts';
    const deleted = 'hidden/deleted.ts';
    const sibling = 'hidden-copy/keep.ts';
    for (const file of [keep, deleted, sibling]) write(file);
    await index([keep, deleted, sibling]);

    fs.unlinkSync(path.join(root, deleted));
    write(sibling, 'export const edited = 2;');
    // A fallback filesystem walk would discover this new file.
    write('hidden/new.ts');

    const omitted: string[] = [];
    const execFile = childProcess.execFileSync;
    vi.spyOn(childProcess, 'execFileSync').mockImplementation(((...args: Parameters<typeof execFile>) => {
      const result = execFile(...args);
      const [command, flags, options] = args;
      if (command !== 'git' || options?.cwd !== root || typeof result !== 'string' ||
          flags?.join(' ') !== 'ls-files -z -o --exclude-standard') return result;
      return result.split('\0').filter(file => {
        if (!file.startsWith('hidden/')) return true;
        omitted.push(file);
        return false;
      }).join('\0');
    }) as typeof execFile);

    const dir = path.join(root, 'hidden');
    const open = fs.opendirSync;
    const listing = vi.spyOn(fs, 'opendirSync').mockImplementation((file, options) => {
      if (file === dir) throw Object.assign(new Error('Directory listing denied'), { code: 'EPERM' });
      return open(file, options);
    });

    const changes = graph.getChangedFiles();
    expect(omitted.sort()).toEqual([keep, 'hidden/new.ts']);
    expect(changes).toEqual({ added: [], modified: [sibling], removed: [deleted] });
    expect(listing).toHaveBeenCalledWith(dir);
  });

  it.runIf(canDenyAccess)('keeps hidden sources and reports exclusions and changes elsewhere', async () => {
    const marker = 'shop/layout/theme.liquid';
    const template = 'shop/templates/home.json';
    const group = 'shop/sections/group.json';
    const source = 'shop/lib/name.ts';
    const included = 'shop/lib/forced.ts';
    const sibling = 'shop-copy/name.ts';
    const json = '{"sections":{"main":{"type":"banner"}}}';
    write(marker, '{{ content_for_layout }}');
    write(template, json);
    write(group, json);
    for (const file of [source, included, sibling]) write(file);
    write('.gitignore', included + '\n');
    write('codegraph.json', JSON.stringify({ include: [included] }));
    await index([marker, template, group, source, included, sibling]);
    expect(graph.getFile(template)?.language).toBe('liquid');

    denyListing('shop', 0o000, () => {
      expect(() => fs.statSync(path.join(root, template))).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect.soft(graph.getChangedFiles()).toEqual(unchanged);

      changeConfig({ include: [included], exclude: [source] });
      write(sibling, 'export const edited = 2;');
      write('new.ts');
      expect.soft(graph.getChangedFiles()).toEqual({
        added: ['new.ts'], modified: [sibling], removed: [source],
      });
    });

    fs.unlinkSync(path.join(root, group));
    write(template, json + '\n');
    const changes = graph.getChangedFiles();
    expect(changes.added).toEqual(['new.ts']);
    expect(changes.modified.sort()).toEqual([sibling, template].sort());
    expect(changes.removed.sort()).toEqual([source, group].sort());
  });

  it.runIf(canDenyAccess)('checks current rules and real deletions under a searchable directory', async () => {
    const keep = 'one/inner/keep.ts';
    const included = 'one/inner/included.ts';
    const ignored = 'one/inner/ignored.ts';
    const excluded = 'one/inner/excluded.ts';
    const deleted = 'one/inner/deleted.ts';
    const replaced = 'one/inner/replaced.ts';
    const custom = 'one/inner/lang.data';
    const files = [keep, included, ignored, excluded, deleted, replaced, custom];
    write('codegraph.json', JSON.stringify({ extensions: { '.data': 'typescript' } }));
    for (const file of files) write(file);
    await index(files);

    write('one/inner/.gitignore', 'included.ts\nignored.ts\n');
    changeConfig({ include: [included], exclude: [excluded] });
    fs.unlinkSync(path.join(root, deleted));
    fs.unlinkSync(path.join(root, replaced));
    fs.mkdirSync(path.join(root, replaced));
    const removed = [ignored, excluded, deleted, replaced, custom].sort();
    denyListing('one', 0o100, () => {
      expect(fs.statSync(path.join(root, keep)).isFile()).toBe(true);
      const changes = graph.getChangedFiles();
      expect.soft({ ...changes, removed: changes.removed.sort() }).toEqual({ ...unchanged, removed });
    });

    write(included, 'export const edited = 2;');
    const changes = graph.getChangedFiles();
    expect({ ...changes, removed: changes.removed.sort() }).toEqual({ added: [], modified: [included], removed });
  });
});
