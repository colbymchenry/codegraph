/**
 * `codegraph init --local-only` (#910): a `.codegraph/.gitignore` that ignores
 * itself, so a project's CodeGraph data leaves no trace in `git status`.
 *
 * The default stays as it was, because a committed `.gitignore` is how a team
 * shares the rule. So these also pin what must NOT be rewritten: a file with the
 * user's own rules, and a file a repository has already committed.
 */

import { describe, it, expect, beforeEach, afterEach, vi, type TestContext } from 'vitest';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDirectory, getCodeGraphDir, makeGitignoreLocalOnly, validateDirectory } from '../src/directory';
import CodeGraph from '../src/index';

vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>() }));
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const { execFileSync, spawnSync } = childProcess;
const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

// These index a project and spawn the real CLI, up to several times a test.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const LOCAL_ONLY = '*\n';
const DEFAULT = `# CodeGraph data files — local to each machine, not for committing.
# Ignore everything in .codegraph/ except this file itself, so transient
# files (the database, daemon.pid, sockets, logs) never show up in git.
*
!.gitignore
`;
const STALE_DEFAULT = `# CodeGraph data files
*.db
*.db-wal
*.db-shm
cache/
.dirty
`;

describe('local-only .codegraph/.gitignore', () => {
  let dir: string;
  let gitignore: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-local-only-'));
    gitignore = path.join(dir, '.codegraph', '.gitignore');
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function seedGitignore(content: string): void {
    fs.mkdirSync(path.dirname(gitignore), { recursive: true });
    fs.writeFileSync(gitignore, content);
  }

  function seedSymlink(link: string, content: string | null, skip: TestContext['skip']): string {
    const target = path.join(dir, 'outside');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    if (content !== null) fs.writeFileSync(target, content);
    try {
      fs.symlinkSync(target, link, 'file');
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
        skip('Creating file symlinks requires Windows Developer Mode or symlink privileges');
      }
      throw err;
    }
    return target;
  }

  function fileIdentity(file: string): { dev: bigint; ino: bigint } {
    const { dev, ino } = fs.lstatSync(file, { bigint: true });
    return { dev, ino };
  }

  function beforeGitignoreCreate(interleave: () => void): void {
    const writeFileSync = fs.writeFileSync;
    const openSync = fs.openSync;
    const linkSync = fs.linkSync;
    let interleaved = false;
    function beforeCreate(): void {
      if (interleaved) return;
      interleaved = true;
      interleave();
    }
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (file === gitignore) beforeCreate();
      writeFileSync(file, data, options);
    });
    const open = vi.isMockFunction(openSync) ? openSync.getMockImplementation()! : openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === gitignore && typeof flags === 'number' && (flags & fs.constants.O_CREAT)) beforeCreate();
      return open(file, flags, mode);
    });
    vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      if (destination === gitignore) beforeCreate();
      linkSync(source, destination);
    });
  }

  function expectNoGitignoreStaging(): void {
    expect(fs.readdirSync(path.dirname(gitignore)).filter((name) => name.startsWith('.gitignore-new-'))).toEqual([]);
  }

  function git(...args: string[]): string {
    return execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'CodeGraph Test',
        GIT_AUTHOR_EMAIL: 'codegraph-test@example.invalid',
        GIT_COMMITTER_NAME: 'CodeGraph Test',
        GIT_COMMITTER_EMAIL: 'codegraph-test@example.invalid',
      },
    });
  }

  function initRepo(): void {
    git('init', '-q');
    git('add', 'a.ts');
    git('commit', '-qm', 'baseline');
  }

  function codegraph(...args: string[]): { code: number | null; output: string } {
    const run = spawnSync(process.execPath, [BIN, ...args], {
      cwd: dir,
      encoding: 'utf-8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1', DO_NOT_TRACK: '1', CODEGRAPH_TELEMETRY: '0' },
    });
    return { code: run.status, output: run.stdout + run.stderr };
  }

  describe('Linked index ignore files', () => {
    describe.each([
      ['a dangling link', null],
      ['a link to a stale default', STALE_DEFAULT],
    ] as const)('%s', (_label, content) => {
      it.for([
        { operation: 'directory creation', run: createDirectory, expected: undefined },
        { operation: 'repair on open', run: validateDirectory, expected: { valid: true, errors: [] } },
        { operation: 'local-only conversion', run: makeGitignoreLocalOnly, expected: 'linked' },
      ])('leaves the link and its target alone during $operation', ({ run, expected }, { skip }) => {
        const target = seedSymlink(gitignore, content, skip);
        const link = fs.readlinkSync(gitignore);
        const identity = fileIdentity(gitignore);

        const result = run(dir);

        expect(fs.readlinkSync(gitignore)).toBe(link);
        expect(fileIdentity(gitignore)).toEqual(identity);
        if (content === null) expect(fs.existsSync(target)).toBe(false);
        else expect(fs.readFileSync(target)).toEqual(Buffer.from(content));
        expect(result).toEqual(expected);
      });
    });

    it.each([false, true])('opens the index when another creator wins (write-only: %s)', (writeOnly) => {
      CodeGraph.initSync(dir).close();
      fs.unlinkSync(gitignore);
      let won = false;
      const openSync = fs.openSync;
      if (writeOnly) {
        vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
          if (file === gitignore && won && typeof flags === 'number' && !(flags & fs.constants.O_WRONLY)) {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          }
          return openSync(file, flags, mode);
        });
      }
      beforeGitignoreCreate(() => {
        const umask = writeOnly && process.platform !== 'win32' ? process.umask(0o477) : undefined;
        try {
          CodeGraph.openSync(dir, { readOnly: true }).close();
          won = true;
        } finally {
          if (umask !== undefined) process.umask(umask);
        }
      });

      CodeGraph.openSync(dir, { readOnly: true }).close();

      expect(won).toBe(true);
      fs.chmodSync(gitignore, 0o600);
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(DEFAULT);
    });

    it('rejects an index with a missing ignore file that cannot be created', () => {
      CodeGraph.initSync(dir).close();
      fs.unlinkSync(gitignore);
      beforeGitignoreCreate(() => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      });

      expect(() => CodeGraph.openSync(dir, { readOnly: true })).toThrow('could not be created');
      expect(fs.existsSync(gitignore)).toBe(false);
    });

    it.for([
      { operation: 'repair', stage: 'write' },
      { operation: 'local-only', stage: 'write' },
      { operation: 'repair', stage: 'close' },
      { operation: 'local-only', stage: 'close' },
    ])('surfaces a failed $stage after exclusive creation during $operation', ({ operation, stage }) => {
      fs.mkdirSync(path.dirname(gitignore));
      const openSync = fs.openSync;
      const closeSync = fs.closeSync;
      const writeFileSync = fs.writeFileSync;
      const failure = stage === 'write'
        ? Object.assign(new Error('file size limit exceeded'), { code: 'EFBIG' })
        : Object.assign(new Error('I/O error closing the file'), { code: 'EIO' });
      let created: number | undefined;
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        const fd = openSync(file, flags, mode);
        const stagingFile = typeof file === 'string' && process.platform === 'win32' &&
          path.dirname(file) === path.dirname(gitignore) && path.basename(file).startsWith('.gitignore-new-');
        if ((file === gitignore || stagingFile) &&
            (flags === 'wx' || (typeof flags === 'number' && (flags & fs.constants.O_EXCL)))) {
          created = fd;
        }
        return fd;
      });
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (file === gitignore) {
          // Mirror the path-based writer's exclusive open before the write fails.
          const fd = openSync(file, 'wx');
          try {
            if (stage === 'close') writeFileSync(fd, data);
          } finally {
            closeSync(fd);
          }
          throw failure;
        }
        if (stage === 'write' && created !== undefined && file === created) throw failure;
        writeFileSync(file, data, options);
      });
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        closeSync(fd);
        if (fd !== created) return;
        created = undefined;
        if (stage === 'close') throw failure;
      });

      if (operation === 'local-only') {
        expect(() => makeGitignoreLocalOnly(dir)).toThrow(failure);
      } else {
        expect(validateDirectory(dir)).toEqual({
          valid: false,
          errors: ['.gitignore missing in .codegraph directory and could not be created'],
        });
      }
      if (process.platform === 'win32') {
        expect(fs.existsSync(gitignore)).toBe(false);
      } else if (stage === 'write') {
        expect(fs.statSync(gitignore).size).toBe(0);
      } else {
        expect(fs.readFileSync(gitignore, 'utf-8')).toBe(operation === 'repair' ? DEFAULT : LOCAL_ONLY);
      }
      expectNoGitignoreStaging();
    });

    it('reports unchanged when another conversion writes the missing file first', () => {
      fs.mkdirSync(path.dirname(gitignore));
      let winner: ReturnType<typeof makeGitignoreLocalOnly> | undefined;
      beforeGitignoreCreate(() => {
        winner = makeGitignoreLocalOnly(dir);
      });

      expect(makeGitignoreLocalOnly(dir)).toBe('unchanged');
      expect(winner).toBe('written');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
      expect(fs.lstatSync(gitignore).nlink).toBe(1);
      expectNoGitignoreStaging();
    });

    it('leaves a dangling symlink that appears just before file creation', ({ skip }) => {
      const pending = `${gitignore}.pending`;
      const target = seedSymlink(pending, null, skip);
      const link = fs.readlinkSync(pending);
      const identity = fileIdentity(pending);
      beforeGitignoreCreate(() => fs.renameSync(pending, gitignore));

      const result = makeGitignoreLocalOnly(dir);

      expect(fs.readlinkSync(gitignore)).toBe(link);
      expect(fileIdentity(gitignore)).toEqual(identity);
      expect(fs.existsSync(target)).toBe(false);
      expect(result).toBe('linked');
      expectNoGitignoreStaging();
    });

    describe.runIf(process.platform === 'win32')('staging file identity', () => {
      it.each(['before publication', 'during publication', 'after publication'])('preserves a replacement inserted %s', (when) => {
        fs.mkdirSync(path.dirname(gitignore));
        const saved = path.join(dir, 'saved');
        const replacement = '!replacement\n';
        const openSync = fs.openSync;
        const closeSync = fs.closeSync;
        const linkSync = fs.linkSync;
        let staged: string | undefined;
        let stageFd: number | undefined;
        function replaceStage(file: string): void {
          fs.renameSync(file, saved);
          fs.writeFileSync(file, replacement);
        }

        vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
          const fd = openSync(file, flags, mode);
          if (typeof file === 'string' && typeof flags === 'number' && (flags & fs.constants.O_EXCL)) {
            staged = file;
            stageFd = fd;
          }
          return fd;
        });
        if (when === 'before publication') {
          vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
            closeSync(fd);
            if (fd === stageFd && staged) replaceStage(staged);
          });
        }
        const publish = vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
          if (when === 'during publication') replaceStage(source);
          linkSync(source, destination);
          if (when === 'after publication') replaceStage(source);
        });

        expect(() => makeGitignoreLocalOnly(dir)).toThrow(/Cannot safely (publish|clean up)/);
        expect(staged).toBeDefined();
        expect(fs.readFileSync(staged!, 'utf-8')).toBe(replacement);
        expect(fs.readFileSync(saved, 'utf-8')).toBe(LOCAL_ONLY);
        if (when === 'before publication') {
          expect(publish).not.toHaveBeenCalled();
          expect(fs.existsSync(gitignore)).toBe(false);
        } else if (when === 'after publication') {
          expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
        }
      });
    });

    it.runIf(process.platform === 'win32')('preserves an entry that occupies the staging path first', () => {
      fs.mkdirSync(path.dirname(gitignore));
      const openSync = fs.openSync;
      let occupied: string | undefined;
      let identity: ReturnType<typeof fileIdentity> | undefined;
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (typeof file === 'string' && typeof flags === 'number' && (flags & fs.constants.O_EXCL) &&
            path.basename(file).startsWith('.gitignore-new-')) {
          occupied = file;
          fs.writeFileSync(occupied, 'keep this entry\n');
          identity = fileIdentity(occupied);
        }
        return openSync(file, flags, mode);
      });

      expect(() => makeGitignoreLocalOnly(dir)).toThrow('The temporary ignore file already exists');
      expect(occupied).toBeDefined();
      expect(fileIdentity(occupied!)).toEqual(identity);
      expect(fs.readFileSync(occupied!, 'utf-8')).toBe('keep this entry\n');
      expect(fs.existsSync(gitignore)).toBe(false);
    });

    it('creates the ignore file where Windows reports a drive without hard links as EISDIR', () => {
      const platform = process.platform;
      fs.mkdirSync(path.dirname(gitignore));
      vi.spyOn(fs, 'linkSync').mockImplementation(() => {
        throw Object.assign(new Error('illegal operation on a directory, link'), { code: 'EISDIR' });
      });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(makeGitignoreLocalOnly(dir)).toBe('written');
      } finally {
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      }
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
      expectNoGitignoreStaging();
    });

    describe.runIf(process.platform === 'win32')('Windows filesystem without hard links', () => {
      it('creates the ignore file when publication reports unsupported', () => {
        fs.mkdirSync(path.dirname(gitignore));
        const publish = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
          throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' });
        });

        expect(makeGitignoreLocalOnly(dir)).toBe('written');
        expect(publish).toHaveBeenCalledTimes(1);
        expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
        expectNoGitignoreStaging();
      });

      it('preserves a dangling symlink before trying the fallback', ({ skip }) => {
        const pending = gitignore + '.pending';
        const target = seedSymlink(pending, null, skip);
        const identity = fileIdentity(pending);
        const originalLink = fs.readlinkSync(pending);
        vi.spyOn(fs, 'linkSync').mockImplementation(() => {
          fs.renameSync(pending, gitignore);
          throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' });
        });

        expect(makeGitignoreLocalOnly(dir)).toBe('linked');
        expect(fs.readlinkSync(gitignore)).toBe(originalLink);
        expect(fileIdentity(gitignore)).toEqual(identity);
        expect(fs.existsSync(target)).toBe(false);
        expectNoGitignoreStaging();
      });

      it('does not retry ambiguous publication failures', () => {
        fs.mkdirSync(path.dirname(gitignore));
        const failure = Object.assign(new Error('hard link permission denied'), { code: 'EPERM' });
        vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw failure; });

        expect(() => makeGitignoreLocalOnly(dir)).toThrow(failure);
        expect(fs.existsSync(gitignore)).toBe(false);
        expectNoGitignoreStaging();
      });
    });

    it.for(['before writer open', 'after writer open', 'for a symlink after writer open'])(
      'refuses a file swapped %s',
      (when, { skip }) => {
        seedGitignore(STALE_DEFAULT);
        const original = path.join(dir, 'outside');
        const temporary = gitignore + '.other';
        const replacement = 'user-rule\n';
        const symlink = gitignore + '.symlink';
        if (when === 'for a symlink after writer open') seedSymlink(symlink, null, skip);
        const openSync = fs.openSync;
        let interleaved = false;
        const writer = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
          if (file !== gitignore || typeof flags !== 'number' || !(flags & fs.constants.O_WRONLY)) {
            return openSync(file, flags, mode);
          }
          interleaved = true;
          if (when === 'before writer open') {
            // Leave the pathname correct while handing back the wrong descriptor.
            fs.renameSync(gitignore, original);
            fs.writeFileSync(gitignore, replacement);
            const result = openSync(file, flags, mode);
            fs.renameSync(gitignore, temporary);
            fs.renameSync(original, gitignore);
            return result;
          }

          const result = openSync(file, flags, mode);
          // Leave the descriptor correct while replacing the pathname.
          fs.renameSync(gitignore, original);
          if (when === 'for a symlink after writer open') {
            fs.renameSync(symlink, gitignore);
          } else {
            fs.writeFileSync(gitignore, replacement);
          }
          return result;
        });

        expect(() => makeGitignoreLocalOnly(dir)).toThrow('Cannot safely replace');
        expect(interleaved).toBe(true);
        if (fs.constants.O_NOFOLLOW) {
          expect(writer.mock.calls.some(([file, flags]) => file === gitignore &&
            typeof flags === 'number' && (flags & fs.constants.O_NOFOLLOW) &&
            (flags & fs.constants.O_WRONLY))).toBe(true);
        }
        expect(fs.readFileSync(when === 'before writer open' ? gitignore : original, 'utf-8')).toBe(STALE_DEFAULT);
        if (when === 'for a symlink after writer open') {
          expect(fs.lstatSync(gitignore).isSymbolicLink()).toBe(true);
        } else {
          expect(fs.readFileSync(when === 'before writer open' ? temporary : gitignore, 'utf-8')).toBe(replacement);
        }
      },
    );

    it.for([
      { operation: 'directory creation', run: createDirectory, expected: undefined },
      { operation: 'repair on open', run: validateDirectory, expected: { valid: true, errors: [] } },
      { operation: 'local-only conversion', run: makeGitignoreLocalOnly, expected: 'linked' },
    ])('leaves a hard-linked default during $operation', ({ run, expected }) => {
      seedGitignore(STALE_DEFAULT);
      const target = path.join(dir, 'outside');
      fs.linkSync(gitignore, target);
      const identity = fileIdentity(gitignore);

      const result = run(dir);

      expect(fileIdentity(gitignore)).toEqual(identity);
      expect(fileIdentity(target)).toEqual(identity);
      expect(fs.lstatSync(gitignore).nlink).toBe(2);
      expect(fs.readFileSync(target, 'utf-8')).toBe(STALE_DEFAULT);
      expect(result).toEqual(expected);
    });

    it('leaves a directory at the ignore path', () => {
      fs.mkdirSync(gitignore, { recursive: true });

      expect(validateDirectory(dir)).toEqual({ valid: true, errors: [] });
      expect(() => makeGitignoreLocalOnly(dir)).toThrow();
      expect(fs.lstatSync(gitignore).isDirectory()).toBe(true);
    });

    it('leaves a read-only generated ignore file usable if an upgrade cannot write', () => {
      seedGitignore(STALE_DEFAULT);
      const openSync = fs.openSync;
      fs.chmodSync(gitignore, 0o444);
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === gitignore && typeof flags === 'number' && (flags & fs.constants.O_WRONLY)) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return openSync(file, flags, mode);
      });

      try {
        expect(validateDirectory(dir)).toEqual({ valid: true, errors: [] });
        expect(() => makeGitignoreLocalOnly(dir)).toThrow('permission denied');
        expect(fs.readFileSync(gitignore, 'utf-8')).toBe(STALE_DEFAULT);
      } finally {
        fs.chmodSync(gitignore, 0o600);
      }
    });

    it('leaves a tracked generated ignore file when the Git probe hits EMFILE', () => {
      seedGitignore(DEFAULT);
      git('init', '-q');
      git('add', '.codegraph/.gitignore');
      const probe = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
        throw Object.assign(new Error('spawnSync git EMFILE'), { code: 'EMFILE' });
      });

      expect(() => makeGitignoreLocalOnly(dir)).toThrow('EMFILE');
      expect(probe).toHaveBeenCalledWith('git', expect.arrayContaining(['ls-files']), expect.anything());
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(DEFAULT);
    });

    it('leaves a generated ignore file when Git cannot resolve a repository', () => {
      seedGitignore(DEFAULT);
      fs.writeFileSync(path.join(dir, '.git'), 'gitdir: missing\n');

      expect(() => makeGitignoreLocalOnly(dir)).toThrow(/not a git repository|gitfile does not point to a valid repository/);
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(DEFAULT);
    });

    it('leaves a tracked ignore file absent after it has been removed', () => {
      seedGitignore(DEFAULT);
      git('init', '-q');
      git('add', '.codegraph/.gitignore');
      fs.unlinkSync(gitignore);

      expect(makeGitignoreLocalOnly(dir)).toBe('tracked');
      expect(fs.existsSync(gitignore)).toBe(false);
    });

    it.each([
      ['GIT_GLOB_PATHSPECS', false],
      ['GIT_GLOB_PATHSPECS', true],
      ['GIT_ICASE_PATHSPECS', false],
      ['GIT_ICASE_PATHSPECS', true],
    ])('honors %s during local-only init (tracked: %s)', (variable, tracked) => {
      git('init', '-q');
      if (tracked) {
        seedGitignore(DEFAULT);
        git('add', '.codegraph/.gitignore');
      }

      vi.stubEnv(variable, '1');
      try {
        const { code, output } = codegraph('init', '-y', '--local-only');
        expect(code, output).toBe(0);
        expect(fs.readFileSync(gitignore, 'utf-8')).toBe(tracked ? DEFAULT : LOCAL_ONLY);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.for([
      { state: 'missing', initialized: false },
      { state: 'stale', initialized: false },
      { state: 'missing', initialized: true },
      { state: 'stale', initialized: true },
    ])('explains default repair of a $state tracked file (already initialized: $initialized)', ({ state, initialized }) => {
      if (initialized) CodeGraph.initSync(dir).close();
      seedGitignore(STALE_DEFAULT);
      git('init', '-q');
      git('add', '.codegraph/.gitignore');
      if (state === 'missing') fs.unlinkSync(gitignore);

      const { code, output } = codegraph('init', '-y', '--local-only');

      expect(code, output).toBe(0);
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(DEFAULT);
      expect(output).toContain('Skipped local-only conversion of .codegraph/.gitignore because Git tracks it');
      expect(output).not.toContain('Left .codegraph/.gitignore as it is');
    });

    it.for([
      { label: 'a dangling link', content: null },
      { label: 'a link to a wildcard file', content: LOCAL_ONLY },
    ])('says why it left $label', ({ content }, { skip }) => {
      const target = seedSymlink(gitignore, content, skip);
      const link = fs.readlinkSync(gitignore);
      const identity = fileIdentity(gitignore);

      const { code, output } = codegraph('init', '-y', '--local-only');

      expect(code).toBe(0);
      expect(output).toContain('.codegraph/.gitignore');
      expect(output).toContain('is a link');
      expect(output).not.toContain('your own rules');
      expect(output).not.toContain('A lone *');
      expect(fs.readlinkSync(gitignore)).toBe(link);
      expect(fileIdentity(gitignore)).toEqual(identity);
      if (content === null) expect(fs.existsSync(target)).toBe(false);
      else expect(fs.readFileSync(target)).toEqual(Buffer.from(content));
    });

  });

  describe('makeGitignoreLocalOnly', () => {
    it('writes the wildcard alone when there is no file', () => {
      fs.mkdirSync(path.dirname(gitignore));

      expect(makeGitignoreLocalOnly(dir)).toBe('written');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
    });

    it('writes into the directory the project really uses', () => {
      const custom = process.env.CODEGRAPH_DIR;
      process.env.CODEGRAPH_DIR = '.cg-custom';
      try {
        fs.mkdirSync(getCodeGraphDir(dir));

        expect(makeGitignoreLocalOnly(dir)).toBe('written');
        expect(fs.readFileSync(path.join(dir, '.cg-custom', '.gitignore'), 'utf-8')).toBe(LOCAL_ONLY);
      } finally {
        if (custom === undefined) delete process.env.CODEGRAPH_DIR;
        else process.env.CODEGRAPH_DIR = custom;
      }
    });

    it('replaces the default CodeGraph generates, as the code generates it', () => {
      CodeGraph.initSync(dir).close();
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(DEFAULT);

      expect(makeGitignoreLocalOnly(dir)).toBe('written');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
    });

    it('replaces a default checked out with Windows line endings', () => {
      seedGitignore(DEFAULT.replace(/\n/g, '\r\n'));

      expect(makeGitignoreLocalOnly(dir)).toBe('written');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
    });

    it('replaces a default from before the wildcard', () => {
      seedGitignore(STALE_DEFAULT);

      expect(makeGitignoreLocalOnly(dir)).toBe('written');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
    });

    it.each([
      ['with a newline', '*\n'],
      ['with a Windows newline', '*\r\n'],
    ])('leaves a file that is already local-only, %s', (_label, content) => {
      seedGitignore(content);

      expect(makeGitignoreLocalOnly(dir)).toBe('unchanged');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(content);
    });

    it.each([
      ['the user wrote', 'codegraph.db\n'],
      ['we generated and the user added to', `${DEFAULT}!shared-notes.md\n`],
    ])('leaves a file %s', (_label, content) => {
      seedGitignore(content);

      expect(makeGitignoreLocalOnly(dir)).toBe('customized');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(content);
    });

    it('leaves a default the repository has committed', () => {
      seedGitignore(DEFAULT);
      initRepo();
      git('add', '.codegraph/.gitignore');
      git('commit', '-qm', 'share the rule');

      expect(makeGitignoreLocalOnly(dir)).toBe('tracked');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(DEFAULT);
      expect(git('status', '--porcelain')).toBe('');
    });

    it('replaces a default that is only untracked', () => {
      seedGitignore(DEFAULT);
      initRepo();

      expect(makeGitignoreLocalOnly(dir)).toBe('written');
    });

    it('works outside a git repository', () => {
      seedGitignore(DEFAULT);

      expect(makeGitignoreLocalOnly(dir)).toBe('written');
    });
  });

  describe('codegraph init', () => {
    it('leaves nothing in git status with --local-only', () => {
      initRepo();

      const { code, output } = codegraph('init', '-y', '--local-only');

      expect(code).toBe(0);
      expect(output).toContain('.codegraph/.gitignore now ignores itself');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
      expect(git('status', '--porcelain')).toBe('');
    });

    it('still builds the index', () => {
      codegraph('init', '-y', '--local-only');

      expect(fs.existsSync(path.join(dir, '.codegraph', 'codegraph.db'))).toBe(true);
      expect(codegraph('status').output).toContain('typescript');
    });

    it('keeps its default without the flag', () => {
      initRepo();

      const { code, output } = codegraph('init', '-y');

      expect(code).toBe(0);
      expect(output).not.toContain('ignores itself');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(DEFAULT);
      expect(git('status', '--porcelain')).toContain('.codegraph/');
    });

    it('converts an initialized project, without indexing it again', () => {
      initRepo();
      codegraph('init', '-y');
      const db = path.join(dir, '.codegraph', 'codegraph.db');
      const indexed = fs.statSync(db).mtimeMs;

      const { code, output } = codegraph('init', '-y', '--local-only');

      expect(code).toBe(0);
      expect(output).toContain('Already initialized');
      expect(output).toContain('.codegraph/.gitignore now ignores itself');
      expect(fs.statSync(db).mtimeMs).toBe(indexed);
      expect(git('status', '--porcelain')).toBe('');
    });

    it('says so when there is nothing to convert', () => {
      codegraph('init', '-y', '--local-only');

      expect(codegraph('init', '-y', '--local-only').output).toContain('.codegraph/.gitignore already ignores itself');
    });

    it('survives everything that opens the index afterwards', () => {
      codegraph('init', '-y', '--local-only');

      expect(codegraph('sync').code).toBe(0);
      expect(codegraph('status').code).toBe(0);
      expect(codegraph('index', '--quiet').code).toBe(0);
      expect(codegraph('init', '-y').code).toBe(0);
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe(LOCAL_ONLY);
    });

    it('says why it left a file with the user\'s own rules', () => {
      seedGitignore('codegraph.db\n');

      const { code, output } = codegraph('init', '-y', '--local-only');

      expect(code).toBe(0);
      expect(output).toContain('Left .codegraph/.gitignore as it is because it has your own rules');
      expect(fs.readFileSync(gitignore, 'utf-8')).toBe('codegraph.db\n');
    });

    it('says why it left a committed file, and shows no change in git', () => {
      seedGitignore(DEFAULT);
      initRepo();
      git('add', '.codegraph/.gitignore');
      git('commit', '-qm', 'share the rule');

      const { code, output } = codegraph('init', '-y', '--local-only');

      expect(code).toBe(0);
      expect(output).toContain('Left .codegraph/.gitignore as it is because it is committed');
      expect(git('status', '--porcelain')).toBe('');
    });

    it('refuses an unsafe root before touching anything', () => {
      const home = spawnSync(process.execPath, [BIN, 'init', '-y', '--local-only'], {
        cwd: os.homedir(),
        encoding: 'utf-8',
        env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1' },
      });

      expect(home.status).toBe(1);
      expect(fs.existsSync(path.join(os.homedir(), '.codegraph', '.gitignore'))).toBe(false);
    });

    it('offers the flag in --help', () => {
      expect(codegraph('init', '--help').output).toContain('--local-only');
    });
  });
});
