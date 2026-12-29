import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>() }));
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const layout = 'layout/theme.liquid';
const template = 'templates/customers/home.json';
const group = 'sections/header-group.json';
const outside = 'tools/templates/home.json';
const script = 'tools/actions.ts';
const themeJson = '{"sections":{"main":{"type":"hero"}}}\n';
const changedJson = '{"sections":{"main":{"type":"featured"}}}\n';
const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('status full scan when a Shopify layout marker is inaccessible', () => {
  let root: string;
  let graph: CodeGraph | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-shopify-')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, contents: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, contents);
  }

  function configure(extras: string[] = [], extensions = {}): void {
    const config = 'codegraph.json';
    write(config, JSON.stringify({ extensions, exclude: [layout, config, ...extras] }));
    const mtime = new Date(Date.now() + (extras.length ? 4_000 : 2_000));
    fs.utimesSync(path.join(root, config), mtime, mtime);
  }

  async function index(extensions = {}): Promise<CodeGraph> {
    configure([], extensions);
    write(layout, '{{ content_for_layout }}\n');
    for (const file of [template, group, outside]) write(file, themeJson);
    write(script, 'export const original = true;\n');
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(graph.getFile(template)?.language).toBe('liquid');
    expect(graph.getFile(group)?.language).toBe('liquid');
    expect(graph.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });
    return graph;
  }

  function denyMarker(code: string): () => void {
    const marker = path.join(root, layout);
    const statSync = fs.statSync;
    const existsSync = fs.existsSync;
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === marker) throw Object.assign(new Error('marker lookup failed'), { code });
      return statSync(...args);
    }) as typeof fs.statSync);
    const exists = vi.spyOn(fs, 'existsSync').mockImplementation((file) => file === marker ? false : existsSync(file));
    return () => {
      stat.mockRestore();
      exists.mockRestore();
    };
  }

  function expectChanges(status: CodeGraph, modified: string[], removed: string[]): void {
    const changes = status.getChangedFiles();
    expect(changes.added).toEqual([]);
    expect(changes.modified.sort()).toEqual(modified.sort());
    expect(changes.removed.sort()).toEqual(removed.sort());
  }

  function checkChanges(status: CodeGraph): void {
    expect(status.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });

    write(template, changedJson);
    write(outside, changedJson);
    write(script, 'export const updated = true;\n');
    expectChanges(status, [template, script], []);
    fs.unlinkSync(path.join(root, group));
    expectChanges(status, [template, script], [group]);
  }

  it.runIf(canDenyAccess)('preserves classification across a real directory permission change', async () => {
    const status = await index();
    const layoutDir = path.join(root, 'layout');
    const mode = fs.statSync(layoutDir).mode & 0o777;
    fs.chmodSync(layoutDir, 0);
    try {
      expect(() => fs.statSync(path.join(root, layout))).toThrow(expect.objectContaining({ code: 'EACCES' }));
      checkChanges(status);
    } finally {
      fs.chmodSync(layoutDir, mode);
    }

    expectChanges(status, [template, script], [group]);
    expect(await status.sync()).toMatchObject({ filesAdded: 0, filesModified: 2, filesRemoved: 1 });
    expect(status.getChangedFiles()).toEqual({ added: [], modified: [], removed: [] });

    fs.unlinkSync(path.join(root, layout));
    expect(status.getChangedFiles()).toEqual({ added: [], modified: [], removed: [template] });
  });

  it.each(['EACCES', 'EIO'])('reports edits, real deletions and explicit exclusions when the marker probe returns %s', async (code) => {
    const status = await index();
    expect(status.getFile(outside)).toBeFalsy();
    const restore = denyMarker(code);
    checkChanges(status);

    configure([template]);
    expectChanges(status, [script], [group, template]);
    restore();
    expectChanges(status, [script], [group, template]);
  });

  it.each(['yaml', 'liquid'])('reports a deleted Liquid group still in the Git listing with a %s override', async (language) => {
    const status = await index({ '.json': language });
    denyMarker('EIO');

    const staged = [template, group, outside, script]
      .map((file) => `H 100644 ${'a'.repeat(40)} 0\t${file}\0`).join('');
    const execFile = childProcess.execFileSync;
    const git = vi.spyOn(childProcess, 'execFileSync').mockImplementation(((...args: Parameters<typeof childProcess.execFileSync>) => {
      const [command, flags] = args;
      if (command !== 'git') return execFile(...args);
      if (flags?.includes('--show-toplevel')) return `${root}\n`;
      if (flags?.includes('ls-files')) return flags.includes('-s') ? staged : '';
      throw new Error('Git status unavailable');
    }) as typeof childProcess.execFileSync);

    expectChanges(status, [], []);
    git.mockClear();
    fs.unlinkSync(path.join(root, group));
    write(outside, changedJson);
    expectChanges(status, [outside], [group]);
    expect(git.mock.calls.some(([, flags]) => flags?.includes('ls-files') && flags.includes('-s'))).toBe(true);
  });

  it('keeps using the configured language for JSON outside the theme', async () => {
    const status = await index({ '.json': 'yaml' });
    expect(status.getFile(outside)?.language).toBe('yaml');
    denyMarker('EACCES');

    write(outside, changedJson);
    expect(status.getChangedFiles()).toEqual({ added: [], modified: [outside], removed: [] });
    fs.unlinkSync(path.join(root, outside));
    expect(status.getChangedFiles()).toEqual({ added: [], modified: [], removed: [outside] });
  });
});
