/**
 * Windows + WSL sharing one index on a Windows drive (issue #995).
 *
 * When Windows-native CodeGraph and WSL CodeGraph both open the same
 * `.codegraph/codegraph.db` under `/mnt/<drive>/`, SQLite's locking and `-shm`
 * shared memory don't hold across the 9p/DrvFs bridge and WSL fails with a bare
 * "disk I/O error". These tests pin both halves of the fix:
 *
 *  - a fresh WSL index there gets its own `.codegraph-wsl`, while an index
 *    already in `.codegraph` stays where it is (no silent re-index), and
 *  - such an error is rewritten into the `CODEGRAPH_DIR=.codegraph-wsl`
 *    instruction — only on WSL, only under `/mnt/<drive>`, only for the
 *    default-named index — which MCP answers SUCCESS-shaped (never `isError`,
 *    see AGENTS.md "Errors teach abandonment").
 *
 * WSL detection is injected, the way the watch-policy tests inject it, so the
 * decision runs on any host. The end-to-end cases raise a REAL node:sqlite I/O
 * error by planting a FIFO where SQLite expects the `-shm` file: its lock
 * calls fail exactly like a cross-OS lock does.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection, DatabaseOpenError } from '../src/db';
import { WslSharedIndexError, isSqliteIoError, toWslSharedIndexError } from '../src/db/wsl-shared-index';
import {
  codeGraphDirNameFor,
  findNearestCodeGraphRoot,
  findNearestIndex,
  getCodeGraphDir,
  indexRecordRoot,
  insideIndexDir,
  isInitialized,
  missingIndexMessage,
} from '../src/directory';
import * as records from '../src/index-records';
import { optInExternalIndex } from '../src/external-index';
import { moveIndex } from '../src/index-management';
import { __setWslWindowsDriveForTests, isWslWindowsDrive } from '../src/sync/watch-policy';
import { ToolHandler } from '../src/mcp/tools';

// Engine default-project opens use its lazy CommonJS loader, so the engine
// cases drive the built modules (and set the built module's override).
const { MCPEngine: BuiltMCPEngine } = require('../dist/mcp/engine') as typeof import('../src/mcp/engine');
const builtWatchPolicy = require('../dist/sync/watch-policy') as typeof import('../src/sync/watch-policy');

/** Every path counts as a Windows drive seen from WSL. */
const onWslDrive = (): boolean => true;

const SHARED_DB = '/mnt/c/src/app/.codegraph/codegraph.db';

/** A node:sqlite-shaped I/O error (SQLITE_IOERR_LOCK). */
function ioError(): Error {
  return Object.assign(new Error('disk I/O error'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 3850,
    errstr: 'disk I/O error',
  });
}

function sharedIndexError(): WslSharedIndexError {
  return toWslSharedIndexError(ioError(), SHARED_DB, { isWsl: true })!;
}

describe('isSqliteIoError', () => {
  it('matches the whole SQLITE_IOERR family by its extended code', () => {
    for (const errcode of [10, 522, 3850, 4618, 5130]) {
      expect(isSqliteIoError(Object.assign(new Error('x'), { errcode }))).toBe(true);
    }
  });

  it('does not match other SQLite failures', () => {
    // BUSY, CORRUPT, CANTOPEN, UNIQUE constraint
    for (const errcode of [5, 11, 14, 2067]) {
      expect(isSqliteIoError(Object.assign(new Error('disk I/O error'), { errcode }))).toBe(false);
    }
  });

  it('falls back to the message when no code survived', () => {
    expect(isSqliteIoError(new Error('disk I/O error'))).toBe(true);
    expect(isSqliteIoError(new Error('database is locked'))).toBe(false);
    expect(isSqliteIoError('disk I/O error')).toBe(false);
    expect(isSqliteIoError(null)).toBe(false);
  });
});

describe('toWslSharedIndexError', () => {
  it('rewrites an I/O error on the default index of a WSL /mnt/<drive> project', () => {
    const original = ioError();
    const err = toWslSharedIndexError(original, SHARED_DB, { isWsl: true });
    expect(err).toBeInstanceOf(WslSharedIndexError);
    expect(err!.name).toBe('WslSharedIndexError');
    expect(err!.message).toContain('disk I/O error on the CodeGraph index at /mnt/c/src/app/.codegraph\n');
    expect(err!.message).toContain("Windows and WSL can't share one index on a Windows drive");
    expect(err!.message).toContain('CODEGRAPH_DIR=.codegraph-wsl');
    expect(err!.message).toContain('codegraph init');
    // The original stays reachable, and its SQLite codes still read the same.
    expect(err!.cause).toBe(original);
    expect(err!.errcode).toBe(3850);
    expect(err!.code).toBe('ERR_SQLITE_ERROR');
  });

  it('is idempotent', () => {
    const err = sharedIndexError();
    expect(toWslSharedIndexError(err, SHARED_DB, { isWsl: true })).toBe(err);
  });

  it('leaves the error alone off WSL', () => {
    expect(toWslSharedIndexError(ioError(), SHARED_DB, { isWsl: false })).toBeNull();
  });

  it('leaves the error alone on a native WSL path', () => {
    expect(toWslSharedIndexError(ioError(), '/home/me/app/.codegraph/codegraph.db', { isWsl: true })).toBeNull();
  });

  it('does not treat /mnt/wsl (a Linux mount) as a Windows drive', () => {
    expect(toWslSharedIndexError(ioError(), '/mnt/wsl/app/.codegraph/codegraph.db', { isWsl: true })).toBeNull();
  });

  it('leaves the error alone when WSL already has its own index directory', () => {
    // The advice would be wrong: CODEGRAPH_DIR is already split.
    expect(toWslSharedIndexError(ioError(), '/mnt/c/src/app/.codegraph-wsl/codegraph.db', { isWsl: true })).toBeNull();
  });

  it('leaves other SQLite errors alone', () => {
    const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
    expect(toWslSharedIndexError(busy, SHARED_DB, { isWsl: true })).toBeNull();
  });

  // Real detection: WSL is a Linux kernel, so on any other host the rewrite
  // can never fire, whatever the path looks like.
  it.runIf(process.platform !== 'linux')('never fires off Linux with real detection', () => {
    expect(toWslSharedIndexError(ioError(), SHARED_DB)).toBeNull();
  });

});

async function makeProject(dir: string): Promise<void> {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'sample.ts'), 'export function parseToken() { return 1; }\n');
  (await CodeGraph.init(dir, { index: true })).close();
}

describe('the data directory on a Windows drive under WSL', () => {
  let root: string;
  const prevDir = process.env.CODEGRAPH_DIR;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-dir-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'sample.ts'), 'export function parseToken() { return 1; }\n');
    delete process.env.CODEGRAPH_DIR;
  });

  afterEach(() => {
    __setWslWindowsDriveForTests(null);
    if (prevDir === undefined) delete process.env.CODEGRAPH_DIR;
    else process.env.CODEGRAPH_DIR = prevDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('gives a fresh project its own .codegraph-wsl', async () => {
    __setWslWindowsDriveForTests(onWslDrive);
    expect(codeGraphDirNameFor(root)).toBe('.codegraph-wsl');
    const cg = await CodeGraph.init(root, { index: true });
    cg.close();
    expect(fs.existsSync(path.join(root, '.codegraph-wsl', 'codegraph.db'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.codegraph'))).toBe(false);
    // It keeps itself out of git like .codegraph does.
    expect(fs.readFileSync(path.join(root, '.codegraph-wsl', '.gitignore'), 'utf8')).toMatch(/^\*$/m);
    expect(findNearestCodeGraphRoot(path.join(root, 'src'))).toBe(root);
  });

  it('keeps an index already built in .codegraph, without a re-index', async () => {
    const built = await CodeGraph.init(root, { index: true });
    const nodes = built.getStats().nodeCount;
    built.close();
    __setWslWindowsDriveForTests(onWslDrive);
    expect(getCodeGraphDir(root)).toBe(path.join(root, '.codegraph'));
    expect(isInitialized(root)).toBe(true);
    const reopened = CodeGraph.openSync(root);
    expect(reopened.getStats().nodeCount).toBe(nodes);
    reopened.close();
    expect(fs.existsSync(path.join(root, '.codegraph-wsl'))).toBe(false);
  });

  it('stays on .codegraph-wsl after Windows builds a .codegraph beside it', async () => {
    __setWslWindowsDriveForTests(onWslDrive);
    (await CodeGraph.init(root, { index: true })).close();
    // Windows-native CodeGraph indexes the same tree afterwards.
    __setWslWindowsDriveForTests(() => false);
    (await CodeGraph.init(root, { index: true })).close();
    expect(fs.existsSync(path.join(root, '.codegraph', 'codegraph.db'))).toBe(true);
    __setWslWindowsDriveForTests(onWslDrive);
    expect(codeGraphDirNameFor(root)).toBe('.codegraph-wsl');
  });

  it('reports an unreadable record instead of opening the .codegraph Windows uses', async () => {
    __setWslWindowsDriveForTests(() => false);
    (await CodeGraph.init(root, { index: true })).close();
    __setWslWindowsDriveForTests(onWslDrive);
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    const record = records.indexRecordFile(indexRecordRoot(root));
    try {
      fs.mkdirSync(path.dirname(record), { recursive: true });
      fs.writeFileSync(record, '{');

      expect(isInitialized(root)).toBe(false);
      expect(findNearestIndex(path.join(root, 'src')).missing).toContain(record);
      expect(missingIndexMessage(root)).toContain(record);
    } finally {
      fs.rmSync(record, { force: true });
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('a record of an external index wins over a .codegraph Windows builds, and not over WSL\'s own', async () => {
    __setWslWindowsDriveForTests(onWslDrive);
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      const { folder } = optInExternalIndex(root, { indexDir: indexes });
      (await CodeGraph.init(root, { index: true })).close();
      // Windows-native CodeGraph knows nothing of WSL's record and indexes inside.
      __setWslWindowsDriveForTests(() => false);
      fs.mkdirSync(path.join(root, '.codegraph'));
      const elsewhere = path.join(indexes, 'windows-project');
      fs.mkdirSync(elsewhere);
      (await CodeGraph.init(elsewhere)).close();
      fs.copyFileSync(path.join(elsewhere, '.codegraph', 'codegraph.db'), path.join(root, '.codegraph', 'codegraph.db'));
      __setWslWindowsDriveForTests(onWslDrive);

      expect(getCodeGraphDir(root)).toBe(folder);
      expect(findNearestCodeGraphRoot(path.join(root, 'src'))).toBe(root);

      process.env.CODEGRAPH_DIR = '.codegraph';
      expect(getCodeGraphDir(root)).toBe(path.join(root, '.codegraph'));
      delete process.env.CODEGRAPH_DIR;

      fs.mkdirSync(path.join(root, '.codegraph-wsl'));
      fs.copyFileSync(path.join(root, '.codegraph', 'codegraph.db'), path.join(root, '.codegraph-wsl', 'codegraph.db'));
      expect(getCodeGraphDir(root)).toBe(path.join(root, '.codegraph-wsl'));
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('moves an external index back into .codegraph-wsl, beside the .codegraph Windows uses', async () => {
    __setWslWindowsDriveForTests(onWslDrive);
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      optInExternalIndex(root, { indexDir: indexes });
      (await CodeGraph.init(root, { index: true })).close();
      fs.mkdirSync(path.join(root, '.codegraph'));
      fs.writeFileSync(path.join(root, '.codegraph', 'codegraph.db'), 'the Windows index');

      moveIndex(root, { external: false });

      expect(getCodeGraphDir(root)).toBe(path.join(root, '.codegraph-wsl'));
      expect(isInitialized(root)).toBe(true);
      expect(fs.readFileSync(path.join(root, '.codegraph', 'codegraph.db'), 'utf8')).toBe('the Windows index');
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  /** A project indexed in \`.codegraph\` by an older WSL CodeGraph or by Windows, seen from WSL. */
  async function indexedInCodegraph(): Promise<{ contents: () => Buffer[] }> {
    await makeProject(root);
    const contents = () => ['codegraph.db', '.gitignore'].map((file) => fs.readFileSync(path.join(root, '.codegraph', file)));
    __setWslWindowsDriveForTests(onWslDrive);
    return { contents };
  }

  it('refuses to move an index out of .codegraph, which Windows may use, and names init --external', async () => {
    const { contents } = await indexedInCodegraph();
    const before = contents();
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      expect(() => moveIndex(root, { external: true })).toThrow('"codegraph init --external"');
      expect(() => moveIndex(root, { external: true, indexDir: indexes })).toThrow(`"codegraph init --index-dir \"${indexes}\""`);

      expect(contents()).toEqual(before);
      expect(fs.readdirSync(indexes)).toEqual([]);
      expect(getCodeGraphDir(root)).toBe(path.join(root, '.codegraph'));
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it.each(['.codegraph', 'a/b'])('refuses it too with CODEGRAPH_DIR=%s, and says to unset it', async (value) => {
    const { contents } = await indexedInCodegraph();
    const before = contents();
    process.env.CODEGRAPH_DIR = value;

    expect(() => moveIndex(root, { external: true })).toThrow('Unset CODEGRAPH_DIR');

    expect(contents()).toEqual(before);
  });

  it('names a command that works when pasted: the expanded folder, the project, and where the trails stay', async () => {
    await indexedInCodegraph();
    const refusal = (indexDir: string) => () => moveIndex(root, { external: true, indexDir });

    expect(refusal('~/cg-wsl')).toThrow(`"codegraph init --index-dir "${path.join(os.homedir(), 'cg-wsl')}"" in ${root}`);
    expect(refusal('~/cg-wsl')).toThrow('saved trails stay');
    expect(refusal('')).toThrow('it is empty');
    expect(refusal(path.join(root, 'ix'))).toThrow('inside the project');
  });

  it('takes the parent of the recorded folder for that folder under another casing', () => {
    __setWslWindowsDriveForTests(onWslDrive);
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      const project = path.join(root, 'Proj');
      const otherCasing = path.join(root, 'PROJ');
      fs.mkdirSync(project);
      fs.mkdirSync(otherCasing, { recursive: true });
      const { folder } = optInExternalIndex(project, { indexDir: indexes });

      expect(optInExternalIndex(otherCasing, { indexDir: indexes }).folder).toBe(folder);
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('moves .codegraph-wsl out as on any other drive', async () => {
    __setWslWindowsDriveForTests(onWslDrive);
    await makeProject(root);
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      moveIndex(root, { external: true, indexDir: indexes });

      expect(getCodeGraphDir(root).startsWith(indexes)).toBe(true);
      expect(isInitialized(root)).toBe(true);
      expect(fs.existsSync(path.join(root, '.codegraph-wsl', 'codegraph.db'))).toBe(false);
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('builds its own external index with init --external beside a .codegraph it leaves alone', async () => {
    const { contents } = await indexedInCodegraph();
    const before = contents();
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    const preload = path.join(indexes, 'wsl.cjs');
    const policy = path.resolve(__dirname, '../dist/sync/watch-policy.js');
    fs.writeFileSync(preload, `require(${JSON.stringify(policy)}).__setWslWindowsDriveForTests(() => true);\n`);
    try {
      const output = execFileSync(
        process.execPath,
        ['--liftoff-only', '--require', preload, path.resolve(__dirname, '../dist/bin/codegraph.js'), 'init', root, '--index-dir', indexes, '-y'],
        {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', NO_COLOR: '1' },
        },
      );

      expect(getCodeGraphDir(root).startsWith(indexes), output).toBe(true);
      expect(isInitialized(root)).toBe(true);
      expect(contents()).toEqual(before);
      const cg = CodeGraph.openSync(root);
      expect(cg.searchNodes('parseToken').length).toBeGreaterThan(0);
      cg.close();
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  /** An external index for WSL, with the variable then set to the folder Windows uses. */
  async function externalThenChosen(indexes: string): Promise<string> {
    __setWslWindowsDriveForTests(onWslDrive);
    const { folder } = optInExternalIndex(root, { indexDir: indexes });
    (await CodeGraph.init(root, { index: true })).close();
    process.env.CODEGRAPH_DIR = '.codegraph';
    return folder;
  }

  it.each([true, false])(
    'does not move an index into .codegraph, or delete it for one there, with CODEGRAPH_DIR naming it (index there: %s)',
    async (windows) => {
      const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
      try {
        const folder = await externalThenChosen(indexes);
        const theirs = path.join(root, '.codegraph', 'codegraph.db');
        if (windows) {
          fs.mkdirSync(path.join(root, '.codegraph'));
          fs.copyFileSync(path.join(folder, 'codegraph.db'), theirs);
        }

        expect(() => moveIndex(root, { external: false })).toThrow('Unset CODEGRAPH_DIR');
        if (windows) {
          expect(() => moveIndex(root, { external: true, indexDir: path.join(indexes, 'other') })).toThrow('Unset CODEGRAPH_DIR');
        }

        expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
        expect(fs.existsSync(theirs)).toBe(windows);
      } finally {
        fs.rmSync(indexes, { recursive: true, force: true });
      }
    },
  );

  it('neither scans nor clears .codegraph as leftovers with CODEGRAPH_DIR naming it', async () => {
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      const folder = await externalThenChosen(indexes);
      const theirs = path.join(root, '.codegraph', 'daemon.log');
      fs.mkdirSync(path.join(root, '.codegraph'));
      fs.writeFileSync(theirs, 'Windows');

      expect(() => moveIndex(root, { external: true, indexDir: indexes })).toThrow('Unset CODEGRAPH_DIR');
      CodeGraph.removeIndex(root);

      expect(fs.existsSync(folder)).toBe(false);
      expect(fs.readFileSync(theirs, 'utf8')).toBe('Windows');
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('refuses every move with CODEGRAPH_DIR naming .codegraph, and keeps an index in .codegraph-wsl', async () => {
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      const folder = await externalThenChosen(indexes);
      // What an older CodeGraph's `init` builds beside the external index.
      const own = path.join(root, '.codegraph-wsl', 'codegraph.db');
      fs.mkdirSync(path.dirname(own));
      fs.copyFileSync(path.join(folder, 'codegraph.db'), own);
      const preload = path.join(indexes, 'wsl.cjs');
      const policy = path.resolve(__dirname, '../dist/sync/watch-policy.js');
      fs.writeFileSync(preload, `require(${JSON.stringify(policy)}).__setWslWindowsDriveForTests(() => true);\n`);
      const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');

      for (const to of [['--index-dir', indexes], ['--external'], ['--internal']]) {
        const run = spawnSync(process.execPath, ['--liftoff-only', '--require', preload, bin, 'move', root, ...to, '-y'], {
          encoding: 'utf-8',
          env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', NO_COLOR: '1' },
        });
        expect(run.status, run.stdout + run.stderr).toBe(1);
        expect(run.stderr).toContain('Unset CODEGRAPH_DIR, then run the command again');
      }
      CodeGraph.removeIndex(root);

      expect(fs.existsSync(own)).toBe(true);
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it.each([false, true])('gives init advice that works with CODEGRAPH_DIR naming .codegraph (registered: %s)', async (registered) => {
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    const preload = path.join(indexes, 'wsl.cjs');
    const policy = path.resolve(__dirname, '../dist/sync/watch-policy.js');
    fs.writeFileSync(preload, `require(${JSON.stringify(policy)}).__setWslWindowsDriveForTests(() => true);\n`);
    try {
      if (registered) {
        const folder = await externalThenChosen(path.join(indexes, 'first'));
        fs.mkdirSync(path.join(root, '.codegraph'));
        fs.copyFileSync(path.join(folder, 'codegraph.db'), path.join(root, '.codegraph', 'codegraph.db'));
      } else {
        await indexedInCodegraph();
        process.env.CODEGRAPH_DIR = '.codegraph';
      }

      const output = execFileSync(
        process.execPath,
        ['--liftoff-only', '--require', preload, path.resolve(__dirname, '../dist/bin/codegraph.js'), 'init', root, '--index-dir', path.join(indexes, 'second'), '-y'],
        {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', NO_COLOR: '1' },
        },
      );

      expect(output).toContain(registered ? 'Unset CODEGRAPH_DIR first' : 'unset CODEGRAPH_DIR, then run "codegraph init --index-dir');
      if (!registered) expect(output).not.toContain('codegraph move');
      // The commands, followed.
      delete process.env.CODEGRAPH_DIR;
      if (registered) {
        moveIndex(root, { external: false });
        moveIndex(root, { external: true, indexDir: path.join(indexes, 'second') });
      } else {
        optInExternalIndex(root, { indexDir: path.join(indexes, 'second') });
        (await CodeGraph.init(root, { index: true })).close();
      }
      expect(getCodeGraphDir(root).startsWith(path.join(indexes, 'second'))).toBe(true);
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('never touches the .codegraph beside an external index, by move or uninit', async () => {
    __setWslWindowsDriveForTests(onWslDrive);
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      optInExternalIndex(root, { indexDir: indexes });
      (await CodeGraph.init(root, { index: true })).close();
      fs.mkdirSync(path.join(root, '.codegraph'));
      const theirs = path.join(root, '.codegraph', 'codegraph.db');
      fs.writeFileSync(theirs, 'the Windows index');

      expect(() => moveIndex(root, { external: true, indexDir: indexes })).toThrow('already in');
      CodeGraph.removeIndex(root);

      expect(fs.readFileSync(theirs, 'utf8')).toBe('the Windows index');
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('finds the record under another casing of a root on the Windows drive', () => {
    __setWslWindowsDriveForTests(onWslDrive);
    const indexes = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-external-'));
    try {
      // DrvFs is case-insensitive and its realpath keeps the caller's spelling,
      // which two folders here stand in for.
      const project = path.join(root, 'Proj');
      const otherCasing = path.join(root, 'PROJ');
      fs.mkdirSync(project);
      fs.mkdirSync(otherCasing, { recursive: true });
      const { folder } = optInExternalIndex(project, { indexDir: indexes });
      expect(getCodeGraphDir(otherCasing)).toBe(folder);
    } finally {
      fs.rmSync(indexes, { recursive: true, force: true });
    }
  });

  it('takes a link to the Windows drive for what it leads to', () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-link-')));
    try {
      const real = path.join(base, 'drive', 'Proj');
      fs.mkdirSync(real, { recursive: true });
      const link = path.join(base, 'link');
      fs.symlinkSync(real, link, 'junction');
      __setWslWindowsDriveForTests((p) => p.startsWith(path.join(base, 'drive')));

      expect(indexRecordRoot(link)).toBe(indexRecordRoot(real));
      const { folder } = optInExternalIndex(link, { indexDir: path.join(base, 'ix') });
      expect(getCodeGraphDir(real)).toBe(folder);
      // The `.codegraph` Windows builds there wins through neither spelling.
      fs.mkdirSync(path.join(real, '.codegraph'));
      fs.writeFileSync(path.join(real, '.codegraph', 'codegraph.db'), 'the Windows index');
      expect(getCodeGraphDir(real)).toBe(folder);
      expect(getCodeGraphDir(link)).toBe(folder);
      expect(insideIndexDir(link)).toBe(path.join(link, '.codegraph-wsl'));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('does not count a .codegraph with no database as an index', () => {
    __setWslWindowsDriveForTests(onWslDrive);
    fs.mkdirSync(path.join(root, '.codegraph'));
    expect(codeGraphDirNameFor(root)).toBe('.codegraph-wsl');
  });

  it('lets CODEGRAPH_DIR decide', () => {
    __setWslWindowsDriveForTests(onWslDrive);
    process.env.CODEGRAPH_DIR = '.codegraph-custom';
    expect(codeGraphDirNameFor(root)).toBe('.codegraph-custom');
    process.env.CODEGRAPH_DIR = '.codegraph';
    expect(codeGraphDirNameFor(root)).toBe('.codegraph');
  });

  it('keeps .codegraph off a Windows drive', () => {
    __setWslWindowsDriveForTests(() => false);
    expect(codeGraphDirNameFor(root)).toBe('.codegraph');
  });

  // Real detection: only a Linux kernel can be WSL.
  it.runIf(process.platform !== 'linux')('keeps .codegraph off Linux with real detection', () => {
    expect(isWslWindowsDrive('/mnt/c/src/app')).toBe(false);
    expect(codeGraphDirNameFor(root)).toBe('.codegraph');
  });
});

/** Replace the index's `-shm` with a FIFO: SQLite's first read then fails with a real SQLITE_IOERR. */
function breakSharedMemory(dbPath: string): void {
  fs.rmSync(`${dbPath}-shm`, { force: true });
  execFileSync('mkfifo', [`${dbPath}-shm`]);
}

// mkfifo is POSIX-only.
describe.runIf(process.platform !== 'win32')('a real SQLite I/O error on open', () => {
  let root: string;
  let dbPath: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-shared-'));
    await makeProject(root);
    dbPath = path.join(root, '.codegraph', 'codegraph.db');
    breakSharedMemory(dbPath);
  });

  afterEach(() => {
    __setWslWindowsDriveForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('surfaces as the actionable message on WSL + /mnt/<drive>', () => {
    __setWslWindowsDriveForTests(onWslDrive);
    let thrown: unknown;
    try {
      DatabaseConnection.open(dbPath).close();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(WslSharedIndexError);
    // Pins node:sqlite's error shape: the extended code sits on `errcode`.
    const cause = (thrown as WslSharedIndexError).cause as { errcode?: number; message?: string };
    expect(cause.errcode! & 0xff).toBe(10);
    expect(cause.message).toBe('disk I/O error');
    expect((thrown as Error).message).toContain('CODEGRAPH_DIR=.codegraph-wsl');
  });

  it('stays the SQLite error everywhere else, named and placed', () => {
    __setWslWindowsDriveForTests(() => false);
    let thrown: unknown;
    try {
      DatabaseConnection.open(dbPath).close();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(DatabaseOpenError);
    expect(thrown).not.toBeInstanceOf(WslSharedIndexError);
    // SQLite's own failure with the path, not the WSL guidance.
    expect((thrown as Error).message).toContain(`${dbPath}: disk I/O error (SQLITE_IOERR).`);
    expect((thrown as Error).message).not.toContain('CODEGRAPH_DIR');
  });

  describe('through the MCP engine', () => {
    let engine: import('../src/mcp/engine').MCPEngine | undefined;

    beforeEach(() => {
      builtWatchPolicy.__setWslWindowsDriveForTests(onWslDrive);
    });

    afterEach(async () => {
      builtWatchPolicy.__setWslWindowsDriveForTests(null);
      await engine?.stop();
      engine = undefined;
    });

    const expectGuidance = (result: { isError?: boolean; content: Array<{ text: string }> }) => {
      expect(result.isError).not.toBe(true);
      expect(result.content[0]!.text).toContain('CODEGRAPH_DIR=.codegraph-wsl');
      expect(result.content[0]!.text).toContain('If you are an AI agent');
      expect(result.content[0]!.text).not.toContain('No CodeGraph project is loaded');
    };

    it('answers a default-project call with the fix, not "no project loaded"', async () => {
      engine = new BuiltMCPEngine({ watch: false });
      await engine.ensureInitialized(root);
      expectGuidance(await engine.getToolHandler().execute('codegraph_explore', { query: 'parseToken' }));
    });

    it('keeps the fix on the per-call retry path', async () => {
      engine = new BuiltMCPEngine({ watch: false });
      engine.retryInitializeSync(root);
      expectGuidance(await engine.getToolHandler().execute('codegraph_search', { query: 'parseToken' }));
    });

    it('answers an explicit projectPath with the fix', async () => {
      engine = new BuiltMCPEngine({ watch: false });
      expectGuidance(await engine.getToolHandler().execute('codegraph_search', { query: 'parseToken', projectPath: root }));
    });

    it('serves normally once the index opens again', async () => {
      engine = new BuiltMCPEngine({ watch: false });
      engine.retryInitializeSync(root);
      fs.rmSync(`${dbPath}-shm`, { force: true });
      engine.retryInitializeSync(root);
      const result = await engine.getToolHandler().execute('codegraph_search', { query: 'parseToken' });
      expect(result.isError).not.toBe(true);
      expect(result.content[0]!.text).toContain('parseToken');
    });
  });
});

describe('ToolHandler answers the shared-index error success-shaped', () => {
  let root: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wsl-tools-'));
    await makeProject(root);
    cg = CodeGraph.openSync(root);
  });

  afterEach(() => {
    cg.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('when a query fails mid-session', async () => {
    cg.searchNodes = () => { throw sharedIndexError(); };
    const result = await new ToolHandler(cg).execute('codegraph_search', { query: 'parseToken' });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]!.text).toContain('CODEGRAPH_DIR=.codegraph-wsl');
  });

  it('on the worker dispatch path', async () => {
    cg.searchNodes = () => { throw sharedIndexError(); };
    const result = await new ToolHandler(cg).executeReadTool('codegraph_search', { query: 'parseToken' });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]!.text).toContain('CODEGRAPH_DIR=.codegraph-wsl');
  });

  it('keeps a genuine malfunction an error', async () => {
    cg.searchNodes = () => { throw new Error('disk I/O error'); };
    const result = await new ToolHandler(cg).execute('codegraph_search', { query: 'parseToken' });
    expect(result.isError).toBe(true);
  });

  it('forgets a recorded open failure once a default project loads', async () => {
    const handler = new ToolHandler(null);
    handler.setDefaultOpenFailure(sharedIndexError());
    expect((await handler.execute('codegraph_search', { query: 'parseToken' })).content[0]!.text)
      .toContain('CODEGRAPH_DIR=.codegraph-wsl');
    handler.setDefaultCodeGraph(cg);
    const result = await handler.execute('codegraph_search', { query: 'parseToken' });
    expect(result.content[0]!.text).not.toContain('CODEGRAPH_DIR');
    expect(result.content[0]!.text).toContain('parseToken');
  });
});
