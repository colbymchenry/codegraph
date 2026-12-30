/**
 * The installer writes through a symbolic link instead of replacing it
 * (#2721) — checked here with the link SIMULATED, so it runs on every machine.
 *
 * The real-link tests in `installer-targets.test.ts` need to create file
 * symlinks, which Windows only allows with Developer Mode or admin rights;
 * where it can't, they are skipped. These two still run: the file system
 * reports one path as a link (lstat) and says where it points (realpath /
 * readlink), and the write must land there, leaving the link's own path alone.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteFileSync } from '../src/installer/targets/shared';

// Plain copies so individual functions can be spied on.
vi.mock('crypto', async (importOriginal) => ({ ...await importOriginal<typeof import('crypto')>() }));
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));
vi.mock('path', async (importOriginal) => ({ ...await importOriginal<typeof import('path')>() }));

describe('Installer — writes land on the file a link points to (link simulated) (#2721)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-link-sim-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Make the file system report `linkPath` as a symbolic link. */
  function reportAsLink(linkPath: string, opts: { realpath: () => string; readlink?: string }): void {
    const realLstat = fs.lstatSync;
    const realRealpath = fs.realpathSync;
    const realReadlink = fs.readlinkSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) =>
      p === linkPath ? ({ isSymbolicLink: () => true } as fs.Stats) : (realLstat as any)(p, ...rest)) as typeof fs.lstatSync);
    vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) =>
      p === linkPath ? opts.realpath() : (realRealpath as any)(p, ...rest)) as typeof fs.realpathSync);
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) =>
      p === linkPath ? opts.readlink : (realReadlink as any)(p, ...rest)) as typeof fs.readlinkSync);
  }

  it('a live link: the file it points to is replaced, and the link\'s own path is never written', () => {
    const linkPath = path.join(dir, 'AGENTS.md');
    const target = path.join(dir, 'dotfiles', 'AGENTS.md');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(linkPath, 'stands in for the link');
    fs.writeFileSync(target, '# shared\n');
    reportAsLink(linkPath, { realpath: () => target });

    atomicWriteFileSync(linkPath, '# shared\nwith codegraph\n');

    expect(fs.readFileSync(target, 'utf-8')).toBe('# shared\nwith codegraph\n');
    expect(fs.readFileSync(linkPath, 'utf-8')).toBe('stands in for the link');
    expect(fs.readdirSync(path.dirname(target))).toEqual(['AGENTS.md']);
  });

  it('a dangling relative link: its file is created relative to the link\'s folder, and a missing folder is an error', () => {
    const linkPath = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(linkPath, 'stands in for the link');
    fs.mkdirSync(path.join(dir, 'dotfiles'));
    const enoent = (): never => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); };
    reportAsLink(linkPath, { realpath: enoent, readlink: path.join('dotfiles', 'AGENTS.md') });

    atomicWriteFileSync(linkPath, 'block\n');
    expect(fs.readFileSync(path.join(dir, 'dotfiles', 'AGENTS.md'), 'utf-8')).toBe('block\n');
    expect(fs.readFileSync(linkPath, 'utf-8')).toBe('stands in for the link');

    vi.restoreAllMocks();
    reportAsLink(linkPath, { realpath: enoent, readlink: path.join('not-cloned', 'AGENTS.md') });
    expect(() => atomicWriteFileSync(linkPath, 'block\n')).toThrow(/is a symbolic link to .*not-cloned.*its folder does not exist/);
    expect(fs.existsSync(path.join(dir, 'not-cloned'))).toBe(false);
    expect(fs.readFileSync(linkPath, 'utf-8')).toBe('stands in for the link');
  });
});


describe('Installer atomic config writes', () => {
  let dir: string;
  let config: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-atomic-config-'));
    config = path.join(dir, 'config.json');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['C:config.toml', 'C:'],
    ['C:linked\\..\\config.toml', 'C:linked\\..\\'],
  ])('keeps the exact Windows drive-relative parent of %s', (destination, prefix) => {
    vi.spyOn(path, 'dirname').mockImplementation(path.win32.dirname);
    vi.spyOn(path, 'basename').mockImplementation(path.win32.basename);
    vi.spyOn(fs, 'lstatSync').mockImplementationOnce(() => ({ isSymbolicLink: () => false }) as fs.Stats);
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const denied = Object.assign(new Error('simulated permission error'), { code: 'EACCES' });
    const open = vi.spyOn(fs, 'openSync').mockImplementation(() => { throw denied; });
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw denied; });
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});

    expect(() => atomicWriteFileSync(destination, 'new config')).toThrow(denied);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'wx');
    const temporary = open.mock.calls[0][0] as string;
    expect(temporary.startsWith(prefix)).toBe(true);
    expect(temporary.slice(prefix.length)).toMatch(/^[^/\\]{1,9}$/);
  });

  it('rejects a destination ending in a separator before creating a temporary file', () => {
    fs.mkdirSync(config);
    const open = vi.spyOn(fs, 'openSync');

    expect(() => atomicWriteFileSync(config + path.sep, 'new config')).toThrow();

    expect(open).not.toHaveBeenCalled();
    expect(fs.readdirSync(config)).toEqual([]);
  });

  it('writes to a different temporary name when the candidate differs only in case', () => {
    const destination = path.join(dir, '.aaaaaaaa');
    vi.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.alloc(6));
    const open = vi.spyOn(fs, 'openSync');

    atomicWriteFileSync(destination, 'new config');

    expect(open).toHaveBeenCalledTimes(1);
    const temporary = open.mock.calls[0][0] as string;
    expect(temporary.toLowerCase()).not.toBe(destination.toLowerCase());
    expect(fs.readFileSync(destination, 'utf8')).toBe('new config');
    expect(fs.readdirSync(dir)).toEqual([path.basename(destination)]);
  });

  it('retries when another writer claims its temporary filename first', () => {
    const openSync = fs.openSync;
    const competingFiles: string[] = [];
    vi.spyOn(fs, 'openSync').mockImplementationOnce((file, flags, mode) => {
      expect(typeof file).toBe('string');
      const competingFile = file as string;
      competingFiles.push(competingFile);
      fs.writeFileSync(competingFile, 'other writer', { flag: 'wx' });
      return openSync(file, flags, mode);
    });
    atomicWriteFileSync(config, 'new config');

    expect(competingFiles).toHaveLength(1);
    const competingFile = competingFiles[0];
    expect(fs.readFileSync(competingFile, 'utf8')).toBe('other writer');
    expect(fs.readFileSync(config, 'utf8')).toBe('new config');
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(config), path.basename(competingFile)].sort());
  });

  it('removes a partially written temporary file and keeps the original config', () => {
    fs.writeFileSync(config, 'old config');
    const writeFileSync = fs.writeFileSync;
    const failure = Object.assign(new Error('simulated short write'), { code: 'ENOSPC' });
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
      writeFileSync(file, 'partial content');
      throw failure;
    });
    expect(() => atomicWriteFileSync(config, 'updated config')).toThrow(failure);

    expect(fs.readFileSync(config, 'utf8')).toBe('old config');
    expect(fs.readdirSync(dir)).toEqual([path.basename(config)]);
  });
});
