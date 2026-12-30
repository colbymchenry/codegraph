import { spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
type SyncResult = Awaited<ReturnType<CodeGraph['sync']>>;

function deniedPaths(result: SyncResult): string[] {
  return result.permissionDeniedPaths ?? [];
}

describe('sync with incomplete filesystem access', () => {
  let root: string;
  let graph: CodeGraph | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-access-sync-')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph?.close();
    graph = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, source: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, source);
  }

  async function index(): Promise<CodeGraph> {
    const indexed = CodeGraph.initSync(root);
    graph = indexed;
    expect((await indexed.indexAll()).success).toBe(true);
    return indexed;
  }

  function definitionState(indexed: CodeGraph, file: string) {
    const symbol = indexed.getNodesInFile(file).find((node) => node.kind === 'function' && node.name === 'readValue');
    return {
      file: indexed.getFile(file)?.path,
      symbol: symbol?.name,
      callers: symbol
        ? indexed.getIncomingEdges(symbol.id).filter((edge) => edge.kind === 'calls')
          .map((edge) => indexed.getNode(edge.source)?.filePath).sort()
        : [],
    };
  }

  it.runIf(canDenyAccess).each([
    { mode: 0o111, access: 'directory listing' },
    { mode: 0o444, access: 'entry lookup' },
  ])('keeps indexed definitions and callers across denied $access', async ({ mode }) => {
    const file = 'sub/f.ts';
    const dir = path.join(root, 'sub');
    write(file, 'export function readValue() { return 1; }');
    write('caller.ts', "import { readValue } from './sub/f';\nexport function invoke() { return readValue(); }");
    write('deleted.ts', 'export const deleted = 2;');
    write('control.ts', 'export const control = 3;');
    const indexed = await index();
    const previous = definitionState(indexed, file);
    expect(previous).toEqual({ file, symbol: 'readValue', callers: ['caller.ts'] });
    expect(indexed.getFile('deleted.ts')).toBeTruthy();
    const control = indexed.getFile('control.ts');
    expect(control).toBeTruthy();

    fs.chmodSync(dir, mode);
    try {
      if (mode === 0o111) {
        expect(() => fs.readdirSync(dir)).toThrow(expect.objectContaining({ code: 'EACCES' }));
        expect(fs.statSync(path.join(root, file)).isFile()).toBe(true);
      } else {
        expect(() => fs.statSync(path.join(root, file))).toThrow(expect.objectContaining({ code: 'EACCES' }));
      }
      fs.unlinkSync(path.join(root, 'deleted.ts'));
      write('added.ts', 'export const added = 4;');
      const results = [];
      for (const pass of [1, 2]) {
        const result = await indexed.sync();
        results.push(result);
        expect.soft(definitionState(indexed, file), `graph after denied sync ${pass}`).toEqual(previous);
        expect.soft(result.removedFilePaths ?? []).toEqual(pass === 1 ? ['deleted.ts'] : []);
        expect.soft(indexed.getFile('deleted.ts')).toBeFalsy();
        expect.soft(indexed.getFile('control.ts')).toEqual(control);
        expect.soft(indexed.getFile('added.ts')?.path).toBe('added.ts');
      }
      for (const result of results) {
        expect.soft(deniedPaths(result).some((denied) => denied === 'sub' || denied === file)).toBe(true);
      }
    } finally {
      fs.chmodSync(dir, 0o755);
    }

    fs.unlinkSync(path.join(root, file));
    const removed = await indexed.sync();
    expect.soft(removed.removedFilePaths ?? []).toEqual([file]);
    expect(indexed.getFile(file)).toBeFalsy();
    expect(indexed.getNodesInFile(file)).toEqual([]);
    expect(deniedPaths(removed)).toEqual([]);
  });

  it.runIf(canDenyAccess).each([
    { scope: 'full', paths: undefined },
    { scope: 'caller and competitor', paths: ['hidden/probe.ts', 'aa.ts'] },
    { scope: 'competitor only', paths: ['aa.ts'] },
  ])('keeps the prior import binding during denied caller access ($scope)', async ({ paths }) => {
    const caller = 'hidden/probe.ts';
    const dir = path.join(root, 'hidden');
    write(caller, "import { createOrder } from '../zz';\nexport function invoke() { return createOrder(); }");
    write('zz.ts', 'export function createOrder() { return 2; }');
    let indexed = await index();

    const callTargets = () => indexed.getNodesInFile(caller)
      .filter((node) => node.kind === 'function' && node.name === 'invoke')
      .flatMap((node) => indexed.getOutgoingEdges(node.id))
      .filter((edge) => edge.kind === 'calls')
      .map((edge) => indexed.getNode(edge.target)?.filePath).sort();
    expect(callTargets()).toEqual(['zz.ts']);

    fs.chmodSync(dir, 0o444);
    try {
      expect(() => fs.statSync(path.join(root, caller))).toThrow(expect.objectContaining({ code: 'EACCES' }));
      write('aa.ts', 'export function createOrder() { return 1; }');
      for (const pass of [1, 2]) {
        await indexed.sync({ paths });
        expect.soft(indexed.getFile(caller)?.path, `caller after denied sync ${pass}`).toBe(caller);
        expect.soft(callTargets(), `call targets after denied sync ${pass}`).toEqual(['zz.ts']);
        expect(indexed.getNodesInFile('aa.ts').some((node) => node.kind === 'function' && node.name === 'createOrder')).toBe(true);
      }
      indexed.close();
      graph = undefined;
    } finally {
      fs.chmodSync(dir, 0o755);
    }

    indexed = CodeGraph.openSync(root);
    graph = indexed;
    await indexed.sync(paths ? { paths: [caller] } : {});
    expect(callTargets()).toEqual(['zz.ts']);
    const stable = await indexed.sync();
    expect(stable).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(deniedPaths(stable)).toEqual([]);
    expect(callTargets()).toEqual(['zz.ts']);
  });

  it('applies a nested ignore and confirmed deletion when a directory listing returns EPERM', async () => {
    const dir = path.join(root, 'sub');
    write('sub/f.ts', 'export function readValue() { return 1; }');
    write('sub/excluded.ts', 'export const excluded = 2;');
    write('sub/deleted.ts', 'export const deleted = 3;');
    const indexed = await index();
    for (const file of ['sub/f.ts', 'sub/excluded.ts', 'sub/deleted.ts']) {
      expect(indexed.getFile(file)).toBeTruthy();
    }

    write('sub/.gitignore', 'excluded.ts\n');
    write('sub/new.ts', 'export const newlyAdded = 4;');
    fs.unlinkSync(path.join(root, 'sub', 'deleted.ts'));
    const readdir = fs.readdirSync;
    const denied = vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] === dir) throw Object.assign(new Error('directory listing denied'), { code: 'EPERM' });
      return readdir(...args);
    }) as typeof fs.readdirSync);

    const first = await indexed.sync();
    expect.soft(indexed.getFile('sub/f.ts')?.path).toBe('sub/f.ts');
    expect.soft(first.removedFilePaths?.sort()).toEqual(['sub/deleted.ts', 'sub/excluded.ts']);
    expect(indexed.getFile('sub/excluded.ts')).toBeFalsy();
    expect(indexed.getFile('sub/deleted.ts')).toBeFalsy();
    expect(indexed.getFile('sub/new.ts')).toBeFalsy();
    expect.soft(deniedPaths(first)).toContain('sub');

    denied.mockRestore();
    const recovered = await indexed.sync();
    expect.soft(recovered.addedFilePaths).toEqual(['sub/new.ts']);
    expect(indexed.getFile('sub/excluded.ts')).toBeFalsy();
    expect(deniedPaths(recovered)).toEqual([]);
  });
  function denyListings(...paths: string[]) {
    const denied = new Set(paths.map((file) => path.join(root, file)));
    const readdir = fs.readdirSync;
    return vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
      if (typeof args[0] === 'string' && denied.has(args[0])) {
        throw Object.assign(new Error('directory listing denied'), { code: 'EPERM' });
      }
      return readdir(...args);
    }) as typeof fs.readdirSync);
  }

  function denyStats(...paths: string[]) {
    const denied = new Set(paths.map((file) => path.join(root, file)));
    const stat = fs.statSync;
    return vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (typeof args[0] === 'string' && denied.has(args[0])) {
        throw Object.assign(new Error('stat denied'), { code: 'EPERM' });
      }
      return stat(...args);
    }) as typeof fs.statSync);
  }

  it('reports a root listing denial and reconciles deletions, replacements and override changes', async () => {
    write('codegraph.json', JSON.stringify({ extensions: { '.custom': 'typescript' } }));
    write('sub/keep.ts', 'export const keep = 1;');
    write('sub/drop.custom', 'export const drop = 1;');
    write('sub/replaced.ts', 'export const replaced = 1;');
    write('sub/gone.ts', 'export const gone = 1;');
    write('sub/parent/child.ts', 'export const descendant = 1;');
    const indexed = await index();
    for (const file of ['sub/keep.ts', 'sub/drop.custom', 'sub/replaced.ts', 'sub/gone.ts', 'sub/parent/child.ts']) {
      expect(indexed.getFile(file)).toBeTruthy();
    }

    write('codegraph.json', '{}');
    fs.unlinkSync(path.join(root, 'sub/replaced.ts'));
    fs.mkdirSync(path.join(root, 'sub/replaced.ts'));
    fs.unlinkSync(path.join(root, 'sub/gone.ts'));
    fs.rmSync(path.join(root, 'sub/parent'), { recursive: true });
    write('sub/parent', 'a file replaced the folder');
    denyListings('.');

    const result = await indexed.sync();
    expect.soft(deniedPaths(result)).toEqual(['.']);
    expect.soft(indexed.getFile('sub/keep.ts')).toBeTruthy();
    expect(result.removedFilePaths?.sort()).toEqual([
      'sub/drop.custom', 'sub/gone.ts', 'sub/parent/child.ts', 'sub/replaced.ts',
    ]);
  });

  it('removes a file replaced by a denied directory at the same path', async () => {
    write('replaced.ts', 'export const replaced = 1;');
    const indexed = await index();
    expect(indexed.getFile('replaced.ts')).toBeTruthy();

    fs.unlinkSync(path.join(root, 'replaced.ts'));
    write('replaced.ts/nested.ts', 'export const nested = 1;');
    denyListings('replaced.ts');

    const result = await indexed.sync();
    expect.soft(deniedPaths(result)).toEqual(['replaced.ts']);
    expect(result.removedFilePaths).toEqual(['replaced.ts']);
    expect(indexed.getFile('replaced.ts/nested.ts')).toBeFalsy();
  });

  it('reports new-only directory denials once across ordinary and forced discovery', async () => {
    write('codegraph.json', JSON.stringify({ include: ['visible/**', 'ignored/**', 'excluded/**'], exclude: ['excluded/'] }));
    write('.gitignore', 'ignored/\n');
    const indexed = await index();

    write('visible/new.ts', 'export const visible = 1;');
    write('ignored/new.ts', 'export const ignored = 1;');
    write('excluded/new.ts', 'export const excluded = 1;');
    const denied = denyListings('visible', 'ignored', 'excluded');

    const incomplete = await indexed.sync();
    expect.soft(deniedPaths(incomplete).sort()).toEqual(['ignored', 'visible']);
    expect(incomplete.filesAdded).toBe(0);

    denied.mockRestore();
    const recovered = await indexed.sync();
    expect(recovered.addedFilePaths?.sort()).toEqual(['ignored/new.ts', 'visible/new.ts']);
    expect(deniedPaths(recovered)).toEqual([]);
  });

  it('uses the current force-include and exclusion rules under a denied ignored directory', async () => {
    const config = (include: string[], exclude: string[] = []) =>
      write('codegraph.json', JSON.stringify({ include, exclude }));
    write('.gitignore', 'ignored/\n');
    config(['ignored/**']);
    for (const file of ['keep.ts', 'excluded.ts', 'no-longer-included.ts', 'deleted.ts']) {
      write('ignored/' + file, 'export const source = 1;');
    }
    const indexed = await index();
    expect(indexed.getFile('ignored/no-longer-included.ts')).toBeTruthy();
    config(['ignored/keep.ts', 'ignored/excluded.ts', 'ignored/deleted.ts'], ['ignored/excluded.ts']);
    fs.unlinkSync(path.join(root, 'ignored/deleted.ts'));
    denyListings('ignored');

    const result = await indexed.sync();
    expect.soft(deniedPaths(result)).toEqual(['ignored']);
    expect.soft(indexed.getFile('ignored/keep.ts')).toBeTruthy();
    expect(result.removedFilePaths?.sort()).toEqual([
      'ignored/deleted.ts', 'ignored/excluded.ts', 'ignored/no-longer-included.ts',
    ]);
  });

  for (const real of [false, true]) {
    it.runIf(!real || canDenyAccess)(`applies directly readable descendant ignores under a denied listing (real=${real})`, async () => {
      const prefix = 'lib/core/';
      const ignoreFile = prefix + '.gitignore';
      const names = ['ignored.ts', 'outer.ts', 'forced.ts', 'kept.ts', 'removed.ts', 'nested/child.ts'];
      for (const file of names) write(prefix + file, 'export const source = 1;');
      const indexed = await index();
      for (const file of names) expect(indexed.getFile(prefix + file)).toBeTruthy();

      const rules = 'ignored.ts\nforced.ts\nkept.ts\n!kept.ts\n!outer.ts\nnested/\n';
      write(ignoreFile, rules);
      write('lib/.gitignore', 'core/outer.ts\n');
      write('codegraph.json', JSON.stringify({ include: [prefix + 'forced.ts'] }));
      fs.unlinkSync(path.join(root, prefix + 'removed.ts'));
      // The ordinary walk cannot list lib. Deny the include walk's direct
      // listing too, so a forced path must use its own eligibility evidence.
      const denied = denyListings(...(real ? ['lib/core'] : ['lib', 'lib/core']));
      const lib = path.join(root, 'lib');
      if (real) fs.chmodSync(lib, 0o111);
      const open = vi.spyOn(fs, 'openSync');
      try {
        expect(() => fs.readdirSync(lib)).toThrow(expect.objectContaining({ code: real ? 'EACCES' : 'EPERM' }));
        expect(fs.readFileSync(path.join(root, ignoreFile), 'utf8')).toBe(rules);
        open.mockClear();
        const result = await indexed.sync();
        expect.soft(deniedPaths(result).sort()).toEqual(['lib', 'lib/core']);
        expect.soft(result.removedFilePaths?.sort()).toEqual([
          prefix + 'ignored.ts', prefix + 'nested/child.ts', prefix + 'outer.ts', prefix + 'removed.ts',
        ]);
        for (const retained of ['forced.ts', 'kept.ts']) expect(indexed.getFile(prefix + retained)).toBeTruthy();
        expect.soft(open.mock.calls.filter(([file]) => file === path.join(root, ignoreFile))).toHaveLength(1);

        write(ignoreFile, rules + 'kept.ts\n');
        open.mockClear();
        const second = await indexed.sync();
        expect.soft(second.removedFilePaths).toEqual([prefix + 'kept.ts']);
        expect.soft(open.mock.calls.filter(([file]) => file === path.join(root, ignoreFile))).toHaveLength(1);
      } finally {
        open.mockRestore();
        denied.mockRestore();
        if (real) fs.chmodSync(lib, 0o755);
      }

      const complete = await indexed.sync();
      expect(complete).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
      expect(deniedPaths(complete)).toEqual([]);
      expect(indexed.getFile(prefix + 'forced.ts')).toBeTruthy();
    });
  }

  it.each([false, true])('retains a tracked definition after an indeterminate EIO stat (scoped=%s)', async (scoped) => {
    const file = 'lib/core/source.ts';
    const fullPath = path.join(root, file);
    write(file, 'export function readValue() { return 1; }');
    write('caller.ts', "import { readValue } from './lib/core/source';\nexport function invoke() { return readValue(); }");
    const indexed = await index();
    const before = definitionState(indexed, file);
    expect(before).toEqual({ file, symbol: 'readValue', callers: ['caller.ts'] });

    const stat = fs.statSync;
    const fault = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === fullPath) throw Object.assign(new Error('stat I/O failure'), { code: 'EIO' });
      return stat(...args);
    }) as typeof fs.statSync);
    // existsSync folds failed probes into a false answer in full reconciliation.
    const exists = fs.existsSync;
    const hidden = vi.spyOn(fs, 'existsSync').mockImplementation((file) => file === fullPath ? false : exists(file));
    const scope = scoped ? { paths: [file] } : {};

    const incomplete = await indexed.sync(scope);
    expect.soft(incomplete.removedFilePaths ?? []).toEqual([]);
    expect.soft(incomplete.failedFilePaths).toEqual([file]);
    expect(deniedPaths(incomplete)).toEqual([]);
    expect.soft(definitionState(indexed, file)).toEqual(before);

    fault.mockRestore();
    hidden.mockRestore();
    const complete = await indexed.sync(scope);
    expect.soft(complete).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(complete.failedFilePaths).toBeUndefined();
    expect(definitionState(indexed, file)).toEqual(before);

    fs.unlinkSync(fullPath);
    expect((await indexed.sync(scope)).removedFilePaths).toEqual([file]);
    expect(indexed.getFile(file)).toBeFalsy();
  });

  it('reports leaf EPERM for eligible scoped paths, preserving existing rows and ignoring other paths', async () => {
    for (const file of ['retained.ts', 'removed.ts', 'excluded.ts', 'replaced.ts', 'untouched.ts']) {
      write(file, 'export const source = 1;');
    }
    const indexed = await index();
    for (const file of ['retained.ts', 'removed.ts', 'excluded.ts', 'replaced.ts', 'untouched.ts']) {
      expect(indexed.getFile(file)).toBeTruthy();
    }

    write('codegraph.json', JSON.stringify({ exclude: ['excluded.ts'] }));
    write('new.ts', 'export const newSource = 1;');
    for (const file of ['removed.ts', 'replaced.ts', 'untouched.ts']) fs.unlinkSync(path.join(root, file));
    fs.mkdirSync(path.join(root, 'replaced.ts'));
    const denied = denyStats('retained.ts', 'new.ts', 'excluded.ts');

    const result = await indexed.sync({
      paths: ['retained.ts', 'removed.ts', 'excluded.ts', 'replaced.ts', 'new.ts', 'retained.ts'],
    });
    expect.soft(result.filesChecked).toBe(5);
    expect.soft(deniedPaths(result).sort()).toEqual(['new.ts', 'retained.ts']);
    expect.soft(result.removedFilePaths?.sort()).toEqual(['excluded.ts', 'removed.ts', 'replaced.ts']);
    expect.soft(indexed.getFile('retained.ts')).toBeTruthy();
    expect(indexed.getFile('untouched.ts')).toBeTruthy();
    expect(indexed.getFile('new.ts')).toBeFalsy();

    denied.mockRestore();
    const recovered = await indexed.sync({ paths: ['retained.ts', 'new.ts'] });
    expect(recovered.addedFilePaths).toEqual(['new.ts']);
    expect(deniedPaths(recovered)).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('applies distinct file and directory ignore rules to unresolvable symlinks', async () => {
    write('.gitignore', 'folder-link.ts/\nfile-link.ts\n!file-link.ts/\n');
    write('targets/target.txt', 'export const target = 1;');
    write('targets/dir/child.ts', 'export const child = 1;');
    fs.symlinkSync(path.join(root, 'targets/target.txt'), path.join(root, 'muted.ts'));
    fs.symlinkSync(path.join(root, 'targets/target.txt'), path.join(root, 'folder-link.ts'));
    fs.symlinkSync(path.join(root, 'targets/dir'), path.join(root, 'file-link.ts'));
    // Avoid the directory walk's realpath visit guard choosing the target alias.
    write('codegraph.json', JSON.stringify({ exclude: ['targets/'] }));
    const indexed = await index();
    expect(indexed.getFile('muted.ts')).toBeTruthy();
    expect(indexed.getFile('folder-link.ts')).toBeTruthy();
    expect(indexed.getFile('file-link.ts/child.ts')).toBeTruthy();

    write('.gitignore', 'muted.ts\nfolder-link.ts/\nfile-link.ts\n!file-link.ts/\n');
    const realpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(Object.assign((...args: Parameters<typeof fs.realpathSync>) => {
      if (['muted.ts', 'folder-link.ts', 'file-link.ts'].some((file) => args[0] === path.join(root, file))) {
        throw Object.assign(new Error('symlink lookup denied'), { code: 'EPERM' });
      }
      return realpath(...args);
    }, { native: realpath.native }));

    const result = await indexed.sync();
    expect.soft(deniedPaths(result).sort()).toEqual(['file-link.ts', 'folder-link.ts']);
    expect.soft(indexed.getFile('folder-link.ts')).toBeTruthy();
    expect(indexed.getFile('file-link.ts/child.ts')).toBeTruthy();
    expect(result.removedFilePaths).toEqual(['muted.ts']);

    // The link cannot be resolved, but its own ignore file can still be read.
    write('targets/dir/.gitignore', 'child.ts\n');
    expect(fs.readFileSync(path.join(root, 'file-link.ts/.gitignore'), 'utf8')).toBe('child.ts\n');
    const changed = await indexed.sync();
    expect(changed.removedFilePaths).toEqual(['file-link.ts/child.ts']);
    expect(indexed.getFile('file-link.ts/child.ts')).toBeFalsy();
    expect(indexed.getFile('folder-link.ts')).toBeTruthy();
  });

  it.each([false, true])('reports only permission-blocked template eligibility (scoped=%s)', async (scoped) => {
    const marker = 'layout/theme.liquid';
    const template = 'templates/home.json';
    const newTemplate = 'templates/new.json';
    const section = 'sections/group.json';
    const source = '{"sections": {"hero": {"type": "banner"}}}';
    write(marker, '{{ content_for_layout }}');
    write(template, source);
    write(section, source);
    write('codegraph.json', JSON.stringify({ exclude: ['layout/', section] }));
    const indexed = await index();
    expect(indexed.getFile(template)?.language).toBe('liquid');
    expect(indexed.getFile(section)).toBeFalsy();
    write(newTemplate, source);
    denyStats(marker);
    const scope = scoped ? { paths: [template, newTemplate, section] } : {};

    const incomplete = await indexed.sync(scope);
    expect.soft(deniedPaths(incomplete).sort()).toEqual([template, newTemplate]);
    expect(indexed.getFile(template)?.language).toBe('liquid');
    expect(indexed.getFile(newTemplate)).toBeFalsy();

    write('config/settings_schema.json', '[]');
    const complete = await indexed.sync(scope);
    expect(deniedPaths(complete)).toEqual([]);
    expect(indexed.getFile(newTemplate)?.language).toBe('liquid');
  });

  it.runIf(canDenyAccess)('warns for permission denials during normal CLI sync and stays quiet with --quiet', async () => {
    write('hidden/source.ts', 'export const source = 1;');
    const indexed = await index();
    indexed.close();
    graph = undefined;
    const dir = path.join(root, 'hidden');
    fs.chmodSync(dir, 0o111);
    try {
      const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
      const sync = (...args: string[]) => spawnSync(process.execPath, [bin, 'sync', root, ...args], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const normal = sync();
      expect(normal.status).toBe(0);
      expect.soft(normal.stdout).toMatch(/permission denied.*hidden/i);
      expect.soft(normal.stdout).not.toMatch(/already up to date/i);
      const quiet = sync('--quiet');
      expect(quiet.status).toBe(0);
      expect(quiet.stdout).toBe('');
      expect(quiet.stderr).not.toMatch(/permission denied/i);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

});
