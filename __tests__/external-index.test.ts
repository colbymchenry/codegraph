/**
 * An index kept outside its project (`codegraph init --external`), found again
 * through a per-user record under `~/.codegraph/indexes/`.
 *
 * Every test gets a home of its own, so records and default folders never leak
 * from one into the next. The CLI cases run the built binary.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChildProcess, execFile, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DatabaseConnection } from '../src/db';
import CodeGraph from '../src';
import {
  findIndexRecord,
  findIndexedSubprojectRoots,
  findNearestCodeGraphRoot,
  findNearestIndex,
  getCodeGraphDir,
  indexRecordProblemMessage,
  indexRecordRoot,
  isInitialized,
  missingIndexMessage,
  planFrontload,
  relinkHint,
  resolveServerRoot,
} from '../src/directory';
import { externalIndexPlace, optInExternalIndex, probeFileSystem } from '../src/external-index';
import * as records from '../src/index-records';
import { offerWatchFallback } from '../src/installer';

// Plain copies, so single functions can be spied on.
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof fs>() }));
vi.mock('os', async (importOriginal) => ({ ...await importOriginal<typeof os>() }));

/** Permission bits don't bind root, and Windows has none. */
const MODES_BIND = process.platform !== 'win32' && process.getuid?.() !== 0;

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA };
let tmp: string;
let home: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-external-')));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(savedHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

/** A project where `greet` calls `hello`, with a `src/` to run commands from. */
function makeProject(...segments: string[]): string {
  const dir = path.join(tmp, ...(segments.length ? segments : ['app']));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'a.ts'),
    "export function hello(n: string) { return 'hi ' + n; }\n" +
      'export function greet(n: string) { return hello(n); }\n',
  );
  return dir;
}

function tree(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map((p) => p.split(path.sep).join('/')).sort();
}

const PROJECT_TREE = ['src', 'src/a.ts'];

function recordFiles(): string[] {
  const dir = records.indexRecordsDir();
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => path.join(dir, f)) : [];
}

function callerNames(cg: CodeGraph, name: string): string[] {
  const node = cg.searchNodes(name).find((r) => r.node.name === name)!.node;
  return cg.getCallers(node.id).map((c) => c.node.name);
}

interface Run {
  status: number;
  output: string;
}

function cli(args: string[], cwd: string): Promise<Run> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEGRAPH_NO_DAEMON: '1',
    CODEGRAPH_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    NO_COLOR: '1',
  };
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...args], { cwd, env, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({ status: err ? ((err.code as number) ?? -1) : 0, output: stdout + stderr });
    });
    child.stdin?.end();
  });
}

async function ok(args: string[], cwd: string): Promise<string> {
  const run = await cli(args, cwd);
  expect(run.status, run.output).toBe(0);
  return run.output;
}

async function status(cwd: string): Promise<{ initialized: boolean; indexPath: string }> {
  const output = await ok(['status', '--json'], cwd);
  return JSON.parse(output.split('\n').find((line) => line.startsWith('{'))!);
}

describe('an external index, through the library', () => {
  it('answers from the external folder and writes nothing into the project', async () => {
    const project = makeProject();
    const parent = path.join(tmp, 'indexes');
    const { folder, warnings } = optInExternalIndex(project, { indexDir: parent, probe: () => null });
    expect(warnings).toEqual([]);
    expect(path.dirname(folder)).toBe(parent);
    expect(path.basename(folder)).toMatch(/^app-[0-9a-f]{16}$/);

    const cg = await CodeGraph.init(project, { index: true });
    cg.close();
    const reopened = await CodeGraph.open(project);
    try {
      expect(callerNames(reopened, 'hello')).toEqual(['greet']);
    } finally {
      reopened.close();
    }

    expect(getCodeGraphDir(project)).toBe(folder);
    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    expect(fs.readFileSync(path.join(folder, records.INDEX_MARKER_FILENAME), 'utf-8').trim().toLowerCase())
      .toBe(project.toLowerCase());
    expect(tree(project)).toEqual(PROJECT_TREE);
  });

  // Windows has no mode bits: the folder gets its access from the profile.
  it.runIf(process.platform !== 'win32')('keeps the folder, which holds the source, private', () => {
    const { folder } = optInExternalIndex(makeProject());
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
  });

  it('gives two projects of the same name two folders', async () => {
    const one = makeProject('one', 'app');
    const two = makeProject('two', 'app');
    const first = optInExternalIndex(one).folder;
    const second = optInExternalIndex(two).folder;
    expect(second).not.toBe(first);

    (await CodeGraph.init(one, { index: true })).close();
    expect(getCodeGraphDir(one)).toBe(first);
    expect(getCodeGraphDir(two)).toBe(second);
    expect(isInitialized(one)).toBe(true);
    expect(isInitialized(two)).toBe(false);
  });

  it('prefers an index inside the project, and leaves the record', async () => {
    const project = makeProject();
    const { folder } = optInExternalIndex(project);
    // An older CodeGraph, which knows no records, indexes inside the project.
    const inside = path.join(project, '.codegraph');
    const elsewhere = makeProject('elsewhere');
    (await CodeGraph.init(elsewhere)).close();
    fs.cpSync(path.join(elsewhere, '.codegraph'), inside, { recursive: true });

    expect(getCodeGraphDir(project)).toBe(inside);
    expect(recordFiles()).toHaveLength(1);
    fs.rmSync(inside, { recursive: true });
    expect(getCodeGraphDir(project)).toBe(folder);
  });

  it('still follows a symlinked .codegraph', async () => {
    optInExternalIndex(makeProject('other')); // records exist on this machine
    const project = makeProject();
    const target = path.join(tmp, 'by-hand');
    fs.mkdirSync(target);
    // A junction on Windows, which needs no privilege; elsewhere a symlink.
    fs.symlinkSync(target, path.join(project, '.codegraph'), 'junction');

    (await CodeGraph.init(project, { index: true })).close();
    expect(isInitialized(project)).toBe(true);
    expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
    expect(fs.existsSync(path.join(target, 'codegraph.db'))).toBe(true);
  });

  it('registers one record on a file system without hard links, and the first place stands', () => {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    const project = makeProject();
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'indexes') });

    expect(getCodeGraphDir(project)).toBe(folder);
    expect(recordFiles()).toHaveLength(1);
    const place = { root: records.listIndexRecords()[0]!.record!.root, folder: path.join(tmp, 'other') };
    expect(records.writeIndexRecord(place, () => {}).folder).toBe(folder);
    expect(recordFiles()).toHaveLength(1);
  });

  it('reads no record while nobody has opted in, or while the project holds its own index', async () => {
    const read = vi.spyOn(records, 'readIndexRecord');
    const project = makeProject();
    (await CodeGraph.init(project)).close();
    expect(isInitialized(project)).toBe(true);
    expect(findNearestCodeGraphRoot(path.join(project, 'src'))).toBe(project);
    expect(fs.existsSync(records.indexRecordsDir())).toBe(false);
    expect(read).not.toHaveBeenCalled();

    fs.mkdirSync(records.indexRecordsDir(), { recursive: true });
    expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
    expect(read).not.toHaveBeenCalled();
  });

  it.runIf(MODES_BIND)('reads a record again after it could not be read', () => {
    const project = makeProject();
    const { folder } = optInExternalIndex(project);
    const [record] = recordFiles();
    fs.utimesSync(record!, new Date(), new Date()); // a version no one has read
    fs.chmodSync(record!, 0o000);
    try {
      expect(findIndexRecord(project)?.problem).toContain('EACCES');
    } finally {
      // Changes neither mtime, size nor inode.
      fs.chmodSync(record!, 0o600);
    }
    expect(getCodeGraphDir(project)).toBe(folder);
  });

  it.each([
    ['is a file', (dir: string) => fs.writeFileSync(dir, '')],
    ...(MODES_BIND ? [['cannot be listed', (dir: string) => fs.mkdirSync(dir, { mode: 0o000 })] as const] : []),
  ] as const)('goes on, and says so, when the records folder %s', (_name, spoil) => {
    const project = makeProject();
    const dir = records.indexRecordsDir();
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    spoil(dir);
    try {
      expect(relinkHint(project)).toBeNull();
      expect(missingIndexMessage(project)).toBeNull();
      expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
      expect(records.listIndexRecords().map((e) => e.file)).toEqual([dir]);
      expect(indexRecordProblemMessage(project)).toMatch(/^Cannot read the index records folder /);
      expect(indexRecordProblemMessage(project)).not.toContain('unusable');
    } finally {
      if (fs.statSync(dir).isDirectory()) fs.chmodSync(dir, 0o700);
    }
  });

  it('counts as having no records when there is no home folder', async () => {
    const project = makeProject();
    (await CodeGraph.init(project)).close();
    const none = () => {
      throw Object.assign(new Error('uv_os_homedir returned ENOENT'), { code: 'ERR_SYSTEM_ERROR' });
    };
    for (const homedir of [none, () => '']) {
      vi.spyOn(os, 'homedir').mockImplementation(homedir);
      expect(path.isAbsolute(records.indexRecordsDir())).toBe(true);
      expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
      expect(isInitialized(project)).toBe(true);
      expect(findNearestCodeGraphRoot(path.join(tmp, 'none'))).toBeNull();
      expect(findIndexRecord(project)).toBeNull();
      expect(records.listIndexRecords()).toEqual([]);
      expect(relinkHint(path.join(tmp, 'none'))).toBeNull();
    }
  });

  it('applies a record only while the project is there', async () => {
    const project = makeProject();
    const { folder } = optInExternalIndex(project);
    (await CodeGraph.init(project, { index: true })).close();
    fs.renameSync(project, path.join(tmp, 'moved'));

    expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
    expect(isInitialized(project)).toBe(false);
    expect(findNearestIndex(project)).toEqual({ root: null, missing: null });
    expect(() => optInExternalIndex(project)).toThrow(/is not a folder/);

    fs.renameSync(path.join(tmp, 'moved'), project);
    expect(getCodeGraphDir(project)).toBe(folder);
  });

  it('does not empty an external index from a project folder that lost its contents', async () => {
    const project = makeProject();
    optInExternalIndex(project);
    const cg = await CodeGraph.init(project, { index: true });
    try {
      // What unmounting a drive leaves at its mount point.
      fs.renameSync(path.join(project, 'src'), path.join(tmp, 'away'));
      await expect(cg.sync()).rejects.toThrow(/looks empty, is not mounted or cannot be read/);
      expect(callerNames(cg, 'hello')).toEqual(['greet']);

      // And with the project folder itself gone while it is open.
      fs.rmdirSync(project);
      await expect(cg.sync()).rejects.toThrow(/looks empty, is not mounted or cannot be read/);
      expect(cg.getStats().fileCount).toBe(1);
    } finally {
      cg.close();
    }
  });

  it('does not count a directory at a tracked path as a source file', async () => {
    const project = makeProject();
    const file = path.join(project, 'src', 'a.ts');
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['add', '.'], { cwd: project });
    optInExternalIndex(project);
    const cg = await CodeGraph.init(project, { index: true });
    try {
      fs.rmSync(file);
      fs.mkdirSync(file);
      await expect(cg.sync()).rejects.toThrow(/looks empty, is not mounted or cannot be read/);
      expect(callerNames(cg, 'hello')).toEqual(['greet']);
    } finally {
      cg.close();
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['no search access', 0o000],
    ['no listing access', 0o100],
  ])('changes nothing in an external index of a project folder with %s', async (_name, mode) => {
    const project = makeProject();
    fs.writeFileSync(path.join(project, 'tsconfig.json'), '{ "compilerOptions": { "baseUrl": "src" } }\n');
    optInExternalIndex(project);
    const cg = await CodeGraph.init(project, { index: true });
    const db = (cg as unknown as { db: DatabaseConnection }).db.getDb();
    const dump = () => ({
      files: db.prepare('SELECT * FROM files ORDER BY path').all(),
      edges: db.prepare('SELECT * FROM edges ORDER BY id').all(),
      configs: db.prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").all(),
    });
    try {
      const before = dump();
      expect(before.edges.length).toBeGreaterThan(0);
      expect(before.configs).toHaveLength(1);
      fs.chmodSync(project, mode);
      await expect(cg.sync()).rejects.toThrow(/looks empty, is not mounted or cannot be read.*run "codegraph index"/);
      expect(dump()).toEqual(before);
    } finally {
      fs.chmodSync(project, 0o755);
      cg.close();
    }
  });

  it.each([
    ['an external index of a project that still has a file', true, 'src/b.ts'],
    ['an index inside an emptied project', false, null],
  ])('removes the deleted files from %s', async (_name, external, kept) => {
    const project = makeProject();
    if (external) optInExternalIndex(project);
    if (kept) fs.writeFileSync(path.join(project, kept), 'export const b = 1;\n');
    const cg = await CodeGraph.init(project, { index: true });
    try {
      fs.rmSync(path.join(project, 'src', 'a.ts'));
      expect((await cg.sync()).filesRemoved).toBe(1);
      expect(cg.getStats().fileCount).toBe(kept ? 1 : 0);
    } finally {
      cg.close();
    }
  });

  it('lets an empty codegraph.db inside the project hide nothing', async () => {
    const project = makeProject();
    const stray = path.join(project, '.codegraph', 'codegraph.db');
    fs.mkdirSync(path.dirname(stray));
    fs.writeFileSync(stray, '');
    const { folder } = optInExternalIndex(project);
    (await CodeGraph.init(project, { index: true })).close();

    expect(getCodeGraphDir(project)).toBe(folder);
    expect(isInitialized(project)).toBe(true);
    expect(fs.statSync(stray).size).toBe(0);
  });

  it('leaves the first record standing while its writer is at it, without hard links', () => {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    const root = makeProject();
    const file = records.indexRecordFile(root);
    const other = { root, folder: path.join(tmp, 'other') };
    let second: string | undefined;
    const write = fs.writeFileSync;
    // A writer that creates the record in place shows it empty for a moment.
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((target: string, data: string, options: fs.WriteFileOptions) => {
      if (target !== file || second !== undefined) return write(target, data, options);
      write(target, '', options);
      second = records.writeIndexRecord(other, () => {}).folder;
      return write(target, data);
    }) as typeof fs.writeFileSync);

    const first = records.writeIndexRecord({ root, folder: path.join(tmp, 'mine') }, () => {}).folder;
    second ??= records.writeIndexRecord(other, () => {}).folder;

    expect(second).toBe(first);
    expect(recordFiles()).toEqual([file]);
  });

  it.runIf(process.platform !== 'win32')('refuses a folder already there that others can get into', () => {
    const project = makeProject();
    const indexDir = path.join(tmp, 'shared');
    const { folder } = externalIndexPlace(project, { indexDir });
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o755);

    expect(() => optInExternalIndex(project, { indexDir })).toThrow(/other users can get into it/);
    expect(recordFiles()).toEqual([]);
    expect(fs.readdirSync(folder)).toEqual([]);

    fs.chmodSync(folder, 0o700);
    expect(optInExternalIndex(project, { indexDir }).folder).toBe(folder);
  });

  it.runIf(process.platform !== 'win32')('refuses a folder already there that another user owns', () => {
    const project = makeProject();
    const indexDir = path.join(tmp, 'shared');
    fs.mkdirSync(externalIndexPlace(project, { indexDir }).folder, { recursive: true, mode: 0o700 });
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);

    expect(() => optInExternalIndex(project, { indexDir })).toThrow(/belongs to another user/);
    expect(recordFiles()).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('uses its folder again where the file system keeps no modes', () => {
    const project = makeProject();
    const indexDir = path.join(tmp, 'drive');
    const { folder } = optInExternalIndex(project, { indexDir });
    const stat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((p: string, options?: fs.StatSyncOptions) => {
      const st = stat(p, options) as fs.Stats | undefined;
      if (st && p.startsWith(indexDir)) st.mode |= 0o077;
      return st;
    }) as typeof fs.statSync);

    expect(optInExternalIndex(project, { indexDir }).folder).toBe(folder);
    expect(fs.readdirSync(indexDir)).toEqual([path.basename(folder)]);
  });

  it('names the command to reconnect a moved project from its subfolders, up to the repository', async () => {
    const before = makeProject('before', 'app');
    optInExternalIndex(before);
    (await CodeGraph.init(before, { index: true })).close();
    const after = path.join(tmp, 'after', 'app');
    fs.mkdirSync(path.dirname(after));
    fs.renameSync(before, after);

    expect(relinkHint(path.join(after, 'src'))).toContain(`codegraph relink "${before}" "${after}"`);
    fs.mkdirSync(path.join(after, 'vendored', '.git'), { recursive: true });
    expect(relinkHint(path.join(after, 'vendored'))).toBeNull();
  });

  it('keeps a sub-project whose index folder is missing as a project that is there', async () => {
    const workspace = path.join(tmp, 'ws');
    const alpha = makeProject('ws', 'alpha');
    const beta = makeProject('ws', 'beta');
    fs.writeFileSync(path.join(workspace, 'package.json'), '{}');
    const { folder } = optInExternalIndex(alpha, { indexDir: path.join(tmp, 'drive') });
    (await CodeGraph.init(alpha)).close();
    // A project below the unavailable one is not found in its place.
    (await CodeGraph.init(makeProject('ws', 'alpha', 'inner'))).close();
    (await CodeGraph.init(beta)).close();
    fs.rmSync(path.join(tmp, 'drive'), { recursive: true });
    const gone = `${folder}, but that folder is missing`;

    expect(findIndexedSubprojectRoots(workspace).sort()).toEqual([alpha, beta]);
    expect(missingIndexMessage(alpha)).toContain(`"codegraph uninit" in ${alpha} removes the registration`);
    expect(resolveServerRoot(workspace)).toMatchObject({
      root: null,
      candidates: [beta],
      missing: expect.stringContaining(gone),
    });
    for (const prompt of ['how does greet work', 'how does alpha greet']) {
      expect(planFrontload(workspace, prompt)).toMatchObject({
        exploreRoot: null,
        nudgeProjects: [],
        missing: expect.stringContaining(gone),
      });
    }
    expect(planFrontload(workspace, 'how does beta greet')).toMatchObject({ exploreRoot: beta, nudgeProjects: [] });

    // Alone, it is still not replaced by nothing at all.
    fs.rmSync(beta, { recursive: true });
    expect(resolveServerRoot(workspace)).toMatchObject({ root: null, candidates: [], missing: expect.stringContaining(gone) });
    expect(planFrontload(workspace, 'how does greet work')).toMatchObject({ missing: expect.stringContaining(gone) });
  });

  it('costs a user who never opted in one existence check per lookup', async () => {
    const project = makeProject();
    (await CodeGraph.init(project)).close();
    const spies = (['existsSync', 'statSync', 'lstatSync', 'readdirSync', 'readFileSync'] as const)
      .map((name) => vi.spyOn(fs, name));
    const calls = (run: () => unknown): number => {
      for (const spy of spies) spy.mockClear();
      run();
      return spies.reduce((total, spy) => total + spy.mock.calls.length, 0);
    };
    isInitialized(project); // the database is opened once per version

    // Without records these were 0, 3 and 1.
    expect(calls(() => getCodeGraphDir(project))).toBe(1);
    expect(calls(() => isInitialized(project))).toBe(4);
    const start = path.join(tmp, 'none', 'deep');
    const levels = start.split(path.sep).filter(Boolean).length + 1;
    expect(calls(() => findNearestIndex(start))).toBe(2 * levels);
  });

  it('warns about a network or virtual file system, and still creates the index there', async () => {
    const project = makeProject();
    const probed: string[] = [];
    const { folder, warnings } = optInExternalIndex(project, {
      probe: (dir) => {
        probed.push(dir);
        return 'NFS';
      },
    });
    expect(probed).toEqual([folder]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${folder} is on NFS`);
    (await CodeGraph.init(project, { index: true })).close();
    expect(isInitialized(project)).toBe(true);
  });

  it('puts the default folder in the platform data folder', () => {
    const { defaultIndexParent } = records;
    expect(defaultIndexParent({}, 'linux', '/h')).toBe('/h/.local/share/codegraph/indexes');
    expect(defaultIndexParent({ XDG_DATA_HOME: '/data' }, 'linux', '/h')).toBe('/data/codegraph/indexes');
    expect(defaultIndexParent({ XDG_DATA_HOME: 'relative' }, 'linux', '/h')).toBe('/h/.local/share/codegraph/indexes');
    expect(defaultIndexParent({}, 'darwin', '/h')).toBe('/h/Library/Application Support/codegraph/indexes');
    // Not under %LOCALAPPDATA%\codegraph, which uninstall removes whole.
    expect(defaultIndexParent({ LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\h')).toBe('C:\\L\\codegraph-data\\indexes');
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    'finds the same record under another casing of the root',
    () => {
      const project = makeProject('MixedCase');
      const { folder } = optInExternalIndex(project);
      expect(getCodeGraphDir(path.join(tmp, 'mixedcase'))).toBe(folder);
    },
  );

  it.runIf(process.platform === 'win32')('reports a UNC path as a network share, and a local one not', () => {
    const local = fs.realpathSync.native(tmp);
    expect(probeFileSystem(local)).toBeNull();
    // The administrative share of the same folder.
    expect(probeFileSystem(`\\\\localhost\\${local[0]}$${local.slice(2)}`)).toBe('a network share');
  });

  // Needs the administrative share, so an elevated prompt.
  it.runIf(process.platform === 'win32')('reports a folder on a mapped drive as a network share', ({ skip }) => {
    const local = fs.realpathSync.native(tmp);
    const share = `\\\\localhost\\${local[0]}$`;
    const drive = [...'ZYXWVUTSRQ'].map((letter) => `${letter}:`).find((d) => !fs.existsSync(`${d}\\`));
    if (!drive || !fs.existsSync(share)) skip();
    execFileSync('net', ['use', drive!, share]);
    try {
      expect(probeFileSystem(`${drive}${local.slice(2)}`)).toBe('a network share');
    } finally {
      execFileSync('net', ['use', drive!, '/delete', '/y']);
    }
  });

  it.runIf(process.platform === 'linux')('reports no network file system for a local folder', () => {
    expect(probeFileSystem(tmp)).toBeNull();
  });
});

describe('codegraph with an external index', () => {
  it('init --external answers from a subfolder and through a symlink, and leaves the project clean', async () => {
    const project = makeProject();
    const init = await ok(['init', '--external', project], tmp);
    const parent = records.defaultIndexParent({ LOCALAPPDATA: process.env.LOCALAPPDATA }, process.platform, home);
    const { indexPath, initialized } = await status(project);
    expect(initialized).toBe(true);
    expect(path.dirname(indexPath)).toBe(parent);
    expect(init).toContain(indexPath);
    // An external folder is not the WSL case.
    expect(init).not.toContain('WSL');

    expect(await ok(['callers', 'hello'], path.join(project, 'src'))).toContain('greet');
    const link = path.join(tmp, 'link');
    fs.symlinkSync(project, link, 'junction');
    expect(await ok(['callers', 'hello', '-p', link], tmp)).toContain('greet');
    expect(await ok(['callers', 'hello', '-p', path.join(link, 'src')], tmp)).toContain('greet');

    expect(await ok(['status'], path.join(project, 'src'))).toContain(`Index: ${indexPath}`);
    expect(tree(project)).toEqual(PROJECT_TREE);
  });

  it('lets two processes opt the same project in at once', async () => {
    const project = makeProject();
    const parent = path.join(tmp, 'indexes');
    const args = ['init', '--index-dir', parent, project];
    const [one, two] = await Promise.all([cli(args, tmp), cli(args, tmp)]);
    expect(one.status, one.output).toBe(0);
    expect(two.status, two.output).toBe(0);
    expect(recordFiles()).toHaveLength(1);
    expect(fs.readdirSync(parent)).toHaveLength(1);
    expect(path.dirname((await status(project)).indexPath)).toBe(parent);
    expect(await ok(['callers', 'hello'], project)).toContain('greet');
  });

  it('refuses a second opt-in to another place and names the first', async () => {
    const project = makeProject();
    await ok(['init', '--index-dir', path.join(tmp, 'first'), project], tmp);
    const { indexPath } = await status(project);

    const other = await cli(['init', '--index-dir', path.join(tmp, 'second'), project], tmp);
    expect(other.status, other.output).toBe(1);
    expect(other.output).toContain(indexPath);
    expect(fs.existsSync(path.join(tmp, 'second'))).toBe(false);
    expect((await status(project)).indexPath).toBe(indexPath);

    await ok(['init', '--index-dir', path.join(tmp, 'first'), project], tmp);
  });

  it('does not move an index that is already inside the project', async () => {
    const project = makeProject();
    await ok(['init', project], tmp);
    const output = await ok(['init', '--external', project], tmp);
    expect(output).toContain('does not move an existing index');
    expect((await status(project)).indexPath).toBe(path.join(project, '.codegraph'));
    expect(recordFiles()).toEqual([]);
  });

  it.each([
    ['not JSON', () => '{'],
    ['a relative folder', (root: string) => JSON.stringify({ root, folder: 'somewhere' })],
    ['an empty folder', (root: string) => JSON.stringify({ root, folder: '' })],
  ])('reports a record that is %s, answers nothing for the project and keeps it', async (_name, content) => {
    const project = makeProject();
    await ok(['init', '--external', project], tmp);
    const [record] = recordFiles();
    fs.writeFileSync(record!, content(project));

    const output = await ok(['status'], project);
    expect(output).toContain(`The index record ${record} of ${project} can't be read`);
    expect(output).not.toContain('Not initialized');
    expect(output).not.toContain('Index:');
    expect(await status(project)).not.toHaveProperty('indexPath');
    expect((await cli(['callers', 'hello'], project)).status).not.toBe(0);
    for (const args of [['init'], ['init', '--external']]) {
      const run = await cli(args, project);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(record);
      expect(run.output).toContain('Nothing was changed. Repair or delete it, then run the command again.');
    }
    expect(() => optInExternalIndex(project, { probe: () => null })).toThrow(/Nothing was changed/);
    expect(fs.existsSync(path.join(project, '.codegraph'))).toBe(false);
    expect(fs.readFileSync(record!, 'utf-8')).toBe(content(project));
  });

  it('goes on with the index inside past a record that cannot be read, except to opt in', async () => {
    const project = makeProject();
    (await CodeGraph.init(project, { index: true })).close();
    const record = records.indexRecordFile(project);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, '{');

    for (const args of [['init'], ['init', '--local-only']]) {
      const run = await cli(args, project);
      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain('Already initialized');
    }
    expect((await cli(['init', '--external'], project)).status).toBe(1);
    expect(fs.readFileSync(record, 'utf-8')).toBe('{');
  });

  // Windows reports ENOENT for a name below a file, which reads as no record.
  it.runIf(process.platform !== 'win32')('asks for access to the records folder, never to delete it', () => {
    const project = makeProject();
    const dir = records.indexRecordsDir();
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, '');

    for (const change of [() => optInExternalIndex(project, { probe: () => null }), () => CodeGraph.removeIndex(project)]) {
      expect(change).toThrow(/\. Nothing was (changed|removed)\. Restore access to it, then run the command again\./);
    }
  });

  it('takes a record removed between the look and the read for none', async () => {
    const project = makeProject();
    await ok(['init', '--external', project], tmp);
    const record = records.indexRecordFile(project);
    fs.utimesSync(record, new Date(), new Date(Date.now() + 5000));
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementationOnce((...args) => {
      fs.rmSync(record);
      return open(...args);
    });
    expect(records.readIndexRecord(project)).toBeNull();
    vi.restoreAllMocks();
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'creates nothing when the records folder is not writable',
    async () => {
      const project = makeProject();
      const dir = records.indexRecordsDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o500);
      try {
        const run = await cli(['init', '--index-dir', path.join(tmp, 'indexes'), project], tmp);
        expect(run.status, run.output).toBe(1);
        expect(run.output).toContain('Cannot write the index record');
        expect(fs.existsSync(path.join(tmp, 'indexes'))).toBe(false);
        expect(tree(project)).toEqual(PROJECT_TREE);
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    },
  );

  it('names a missing folder instead of answering from elsewhere, and init recreates it', async () => {
    // A parent project with its own index must not answer for this one.
    const outer = makeProject('outer');
    await ok(['init', outer], tmp);
    const project = makeProject('outer', 'inner');
    await ok(['init', '--index-dir', path.join(tmp, 'drive'), project], tmp);
    const { indexPath } = await status(project);
    fs.rmSync(path.join(tmp, 'drive'), { recursive: true });

    for (const args of [['callers', 'hello'], ['sync'], ['index']]) {
      const run = await cli(args, args[0] === 'index' ? project : path.join(project, 'src'));
      expect(run.status, run.output).not.toBe(0);
      expect(run.output).toContain(`${indexPath}, but that folder is missing`);
    }
    expect(await ok(['status'], project)).toContain(`${indexPath}, but that folder is missing`);
    expect(tree(project)).toEqual(PROJECT_TREE);

    await ok(['init', project], tmp);
    expect((await status(project)).indexPath).toBe(indexPath);
    expect(await ok(['callers', 'hello'], project)).toContain('greet');
    expect(tree(project)).toEqual(PROJECT_TREE);
  });

  it.each([
    ['an empty path', () => ['--index-dir', ''], 'it is empty'],
    ['a folder inside the project', (p: string) => ['--index-dir', path.join(p, 'idx')], 'inside the project'],
    ['the project itself', (p: string) => ['--index-dir', p], 'inside the project'],
    ['a file', (p: string) => ['--index-dir', path.join(p, '..', 'file')], 'is a file'],
    ['--local-only', () => ['--external', '--local-only'], 'cannot be combined'],
  ])('refuses %s and creates nothing', async (_name, flags, message) => {
    const project = makeProject();
    fs.writeFileSync(path.join(tmp, 'file'), '');
    const run = await cli(['init', ...flags(project), project], tmp);
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain(message);
    expect(recordFiles()).toEqual([]);
    expect(tree(project)).toEqual(PROJECT_TREE);
  });

  it('sync of a project that is gone leaves its external index alone', async () => {
    const project = makeProject();
    await ok(['init', '--external', project], tmp);
    const moved = path.join(tmp, 'moved');
    fs.renameSync(project, moved);

    const run = await cli(['sync', project], tmp);

    expect(run.status, run.output).not.toBe(0);
    fs.renameSync(moved, project);
    expect(await ok(['callers', 'hello'], project)).toContain('greet');
  });

  it('index rebuilds in place and leaves the record', async () => {
    const project = makeProject();
    await ok(['init', '--external', project], tmp);
    const { indexPath } = await status(project);
    const [record] = recordFiles();
    const before = { content: fs.readFileSync(record!, 'utf-8'), mtime: fs.statSync(record!).mtimeMs };
    fs.writeFileSync(path.join(project, 'src', 'b.ts'), "import { hello } from './a';\nexport const wave = () => hello('x');\n");

    await ok(['index'], project);

    expect(await ok(['callers', 'hello'], project)).toContain('wave');
    expect((await status(project)).indexPath).toBe(indexPath);
    expect({ content: fs.readFileSync(record!, 'utf-8'), mtime: fs.statSync(record!).mtimeMs }).toEqual(before);
    expect(tree(project)).toEqual(['src', 'src/a.ts', 'src/b.ts']);
  });
});

describe('a second init --external while another command works', () => {
  const env = (): NodeJS.ProcessEnv => ({
    ...process.env,
    CODEGRAPH_NO_DAEMON: '1',
    CODEGRAPH_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    NO_COLOR: '1',
  });
  let holder: ChildProcess;

  afterEach(() => {
    holder.kill('SIGKILL');
  });

  /** A project opted in, its rebuild lock held by a process that stays alive. */
  function held(): { project: string; folder: string } {
    const project = makeProject();
    const { folder } = optInExternalIndex(project, { probe: () => null });
    holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(
      path.join(folder, 'rebuild.pid'),
      JSON.stringify({ pid: holder.pid, mode: 'rebuild', startedAt: Date.now() }),
    );
    return { project, folder };
  }

  function init(project: string, waitMs: number): { done: Promise<Run>; output: () => string } {
    let output = '';
    const child = spawn(process.execPath, [BIN, 'init', '--external', '-y'], {
      cwd: project,
      env: { ...env(), CODEGRAPH_REBUILD_WAIT_MS: String(waitMs) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (b) => (output += b));
    child.stderr!.on('data', (b) => (output += b));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const done = new Promise<Run>((resolve) => {
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ status: code ?? -1, output });
      });
    });
    return { done, output: () => output };
  }

  it('gives up after a while and names what it waited for', { timeout: 60_000 }, async () => {
    const { project, folder } = held();

    const run = await init(project, 1000).done;

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('Waiting');
    expect(run.output).toContain(path.join(folder, 'rebuild.pid'));
  });

  it('does not report success for the index the other left unfinished', { timeout: 60_000 }, async () => {
    // Built elsewhere first, so it can appear while the second one waits.
    const donor = makeProject('donor');
    (await CodeGraph.init(donor, { index: true })).close();
    const built = path.join(donor, '.codegraph', 'codegraph.db');
    const { DatabaseSync } = require('node:sqlite');
    const database = new DatabaseSync(built);
    database.exec("UPDATE project_metadata SET value = 'indexing' WHERE key = 'index_state'");
    database.close();
    const { project, folder } = held();

    const second = init(project, 30_000);
    const end = Date.now() + 20_000;
    while (!second.output().includes('Waiting')) {
      expect(Date.now(), second.output()).toBeLessThan(end);
      await new Promise((r) => setTimeout(r, 25));
    }
    fs.copyFileSync(built, path.join(folder, 'codegraph.db'));
    holder.kill('SIGKILL');
    const run = await second.done;

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('never finished');
    expect(run.output).not.toContain('Already initialized');
  });
});

describe('what a command says about an external index it cannot use', () => {
  const statusJson = async (project: string): Promise<{ initialized: boolean; indexProblem?: string }> => {
    const output = await ok(['status', '--json'], project);
    return JSON.parse(output.split('\n').find((line) => line.startsWith('{'))!);
  };

  it('status --json carries a missing folder and an unusable record', async () => {
    const project = makeProject();
    const { folder } = optInExternalIndex(project, { probe: () => null });
    (await CodeGraph.init(project, { index: true })).close();
    fs.rmSync(folder, { recursive: true });

    const missing = await statusJson(project);
    expect(missing.initialized).toBe(false);
    expect(missing.indexProblem).toContain(folder);

    fs.writeFileSync(records.indexRecordFile(project), '{');
    expect((await statusJson(project)).indexProblem).toContain("can't be read");

    const plain = makeProject('plain');
    expect(await statusJson(plain)).not.toHaveProperty('indexProblem');
  });

  it('explore and node do not tie being indexed to a .codegraph/ folder', async () => {
    const project = makeProject();
    for (const args of [['explore', 'hello'], ['node', 'hello']]) {
      const run = await cli(args, project);
      expect(run.output).toContain('has no CodeGraph index');
      expect(run.output).not.toContain('.codegraph/');
    }
  });
});

describe('uninit with a path', () => {
  it('removes the index of the project named, from anywhere', async () => {
    const project = makeProject();
    const { folder } = optInExternalIndex(project, { probe: () => null });
    (await CodeGraph.init(project, { index: true })).close();
    const here = makeProject('here');
    (await CodeGraph.init(here, { index: true })).close();

    await ok(['uninit', project, '-f'], here);

    expect(fs.existsSync(folder)).toBe(false);
    expect(recordFiles()).toEqual([]);
    expect(isInitialized(here)).toBe(true);
  });
});

describe('the marker of an external folder, empty or cut short', () => {
  const marker = (folder: string) => path.join(folder, records.INDEX_MARKER_FILENAME);

  for (const [name, cut] of [['empty', 0], ['half written', 5]] as const) {
    it(`is written again when ${name} and nothing else is in the folder`, () => {
      const project = makeProject();
      const { folder } = optInExternalIndex(project, { probe: () => null });
      fs.writeFileSync(marker(folder), `${project}\n`.slice(0, cut));

      records.makeIndexFolder(folder, indexRecordRoot(project));

      expect(fs.readFileSync(marker(folder), 'utf-8')).toBe(`${indexRecordRoot(project)}\n`);
    });

    it(`is refused when ${name} and the folder holds a database, the record naming it or not`, () => {
      const project = makeProject();
      const { folder } = optInExternalIndex(project, { probe: () => null });
      fs.writeFileSync(marker(folder), `${project}\n`.slice(0, cut));
      fs.writeFileSync(path.join(folder, 'codegraph.db'), 'an index');

      for (const recorded of [true, false]) {
        if (!recorded) fs.rmSync(records.indexRecordFile(indexRecordRoot(project)));
        expect(() => optInExternalIndex(project, { probe: () => null }))
          .toThrow(`write ${indexRecordRoot(project)} into that file`);
        expect(fs.readFileSync(marker(folder), 'utf-8')).toBe(`${project}\n`.slice(0, cut));
      }
    });
  }

  it('does not let another project take the folder over, or the one a record names remove it', async () => {
    const first = makeProject('first');
    const second = makeProject('second');
    const { folder } = optInExternalIndex(first, { probe: () => null });
    (await CodeGraph.init(first, { index: true })).close();
    records.replaceIndexRecord({ root: indexRecordRoot(second), folder });
    fs.writeFileSync(marker(folder), '');
    const held = tree(folder);

    expect(() => CodeGraph.removeIndex(first)).toThrow(`write ${indexRecordRoot(first)} into ${marker(folder)}`);
    expect(() => optInExternalIndex(second, { probe: () => null })).toThrow('is empty or cut short');

    expect(tree(folder)).toEqual(held);
    expect(fs.readFileSync(marker(folder), 'utf-8')).toBe('');
  });

  it('keeps the old marker whole when writing it is killed, and uninit takes the leftover along', () => {
    const project = makeProject();
    const { folder } = optInExternalIndex(project, { probe: () => null });
    fs.writeFileSync(marker(folder), 'old\n');
    const script =
      "require('fs').renameSync = () => process.kill(process.pid, 'SIGKILL');" +
      'require(process.argv[1]).writeIndexMarker(process.argv[2], process.argv[3]);';

    expect(() => execFileSync(process.execPath, [
      '-e', script, path.resolve(__dirname, '../dist/index-records.js'), folder, indexRecordRoot(project),
    ], { stdio: 'ignore' })).toThrow();

    expect(fs.readFileSync(marker(folder), 'utf-8')).toBe('old\n');
    const left = fs.readdirSync(folder).filter((name) => records.INDEX_MARKER_TMP.test(name));
    expect(left).toHaveLength(1);
    records.writeIndexMarker(folder, indexRecordRoot(project));
    CodeGraph.removeIndex(project);
    expect(fs.existsSync(folder)).toBe(false);
  });
});

describe('the record file', () => {
  it('is not published, or written over, when it cannot be got to the disk', () => {
    const script =
      "require('fs').fsyncSync = () => { throw new Error('no disk'); };" +
      'const r = require(process.argv[1]); const dir = process.argv[2];' +
      "const record = { root: '/a/project', folder: '/a/folder' };" +
      "for (const write of [() => r.writeIndexRecord(record, () => {}, dir), () => r.replaceIndexRecord(record, dir)]) {" +
      '  try { write(); process.exit(1); } catch (err) { if (!/no disk/.test(err.message)) throw err; }' +
      '}';
    const dir = path.join(tmp, 'records');

    execFileSync(process.execPath, ['-e', script, path.resolve(__dirname, '../dist/index-records.js'), dir]);

    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('another project at the old path of an external index', () => {
  it('attaches to that index, and its next sync brings it up to date', async () => {
    const project = makeProject();
    const { folder } = optInExternalIndex(project, { probe: () => null });
    (await CodeGraph.init(project, { index: true })).close();
    fs.rmSync(project, { recursive: true });
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'b.ts'), 'export function newcomer() { return 2; }\n');

    const cg = await CodeGraph.open(project);
    try {
      expect(getCodeGraphDir(project)).toBe(folder);
      expect(cg.searchNodes('greet').length).toBeGreaterThan(0);
      await cg.sync();
      expect(cg.searchNodes('greet')).toEqual([]);
      expect(cg.searchNodes('newcomer').length).toBeGreaterThan(0);
    } finally {
      cg.close();
    }
  });

  it('is not reported by init as the WSL folder, which it is not', async () => {
    const output = await ok(['init', '--index-dir', path.join(tmp, 'ix'), makeProject(), '-y'], tmp);

    expect(output).toContain('outside the project');
    expect(output).not.toContain('Windows drive');
  });
});

describe('init --index-dir for a project registered elsewhere', () => {
  const second = () => path.join(tmp, 'the second');
  const commands = () => ['codegraph move --internal', `codegraph move --index-dir "${second()}"`, 'codegraph uninit'];

  it.each([false, true])('names commands that work (index inside as well: %s)', async (shadowed) => {
    const project = makeProject();
    await ok(['init', '--index-dir', path.join(tmp, 'first'), project], tmp);
    if (shadowed) {
      const { indexPath } = await status(project);
      fs.mkdirSync(path.join(project, '.codegraph'));
      fs.copyFileSync(path.join(indexPath, 'codegraph.db'), path.join(project, '.codegraph', 'codegraph.db'));
    }

    const run = await cli(['init', '--index-dir', second(), project], tmp);

    for (const command of commands()) expect(run.output).toContain(command);
    await ok(['move', '--internal', '-y'], project);
    await ok(['move', '--index-dir', second(), '-y'], project);
    expect(path.dirname((await status(project)).indexPath)).toBe(second());
  });

  it('reports an empty --index-dir as such, whatever else would be refused', async () => {
    const project = makeProject();
    await ok(['init', project], tmp);
    for (const args of [['init', '--index-dir', '', project], ['move', '--index-dir', '', '-y', project]]) {
      const run = await cli(args, tmp);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain('it is empty');
    }
  });
});

describe('git hooks where the file watcher is off', () => {
  const noWatch = process.env.CODEGRAPH_NO_WATCH;
  beforeEach(() => {
    process.env.CODEGRAPH_NO_WATCH = '1';
  });
  afterEach(() => {
    if (noWatch === undefined) delete process.env.CODEGRAPH_NO_WATCH;
    else process.env.CODEGRAPH_NO_WATCH = noWatch;
  });

  function repository(name: string): string {
    const project = makeProject(name);
    execFileSync('git', ['init', '-q', project]);
    return project;
  }
  const hook = (project: string) => path.join(project, '.git', 'hooks', 'post-commit');

  it.each(['--external', '--index-dir'])('are not written by init %s -y, which says how to get them', async (option) => {
    const project = repository('app');
    const args = ['init', option, ...(option === '--index-dir' ? [path.join(tmp, 'ix')] : []), '-y', project];
    for (let run = 0; run < 2; run++) {
      const output = await ok(args, tmp);
      expect(fs.existsSync(hook(project)), output).toBe(false);
      expect(output).toContain('Git sync hooks were not installed');
    }
  });

  it('are not written by plain init -y on a project indexed outside', async () => {
    const project = repository('outside');
    await ok(['init', '--external', '-y', project], tmp);

    for (const recreate of [false, true]) {
      if (recreate) fs.rmSync((await status(project)).indexPath, { recursive: true });
      const output = await ok(['init', '-y', project], tmp);
      expect(fs.existsSync(hook(project)), output).toBe(false);
      expect(output).toContain('Git sync hooks were not installed');
    }
  });

  it('are still written by plain init -y', async () => {
    const project = repository('plain');
    await ok(['init', '-y', project], tmp);
    expect(fs.existsSync(hook(project))).toBe(true);
  });

  it.each([[true, 'manual'], [false, 'hook']] as const)('preselects by where the index goes (external: %s)', async (external, preselected) => {
    const project = repository('asked');
    let initial = '';
    const clack = {
      log: { warn() {}, info() {}, success() {} },
      select: async (question: { initialValue: string }) => (initial = question.initialValue),
      isCancel: () => false,
    } as unknown as Parameters<typeof offerWatchFallback>[0];

    await offerWatchFallback(clack, project, { external });

    expect(initial).toBe(preselected);
    expect(fs.existsSync(hook(project))).toBe(!external);
  });
});

describe('a record or folder that cannot be looked at, inside an indexed project', () => {
  async function nested(): Promise<{ parent: string; child: string; folder: string; record: string }> {
    const parent = makeProject('mono');
    (await CodeGraph.init(parent, { index: true })).close();
    const child = makeProject('mono', 'child');
    const { folder } = optInExternalIndex(child, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await CodeGraph.init(child, { index: true })).close();
    return { parent, child, folder, record: records.indexRecordFile(child) };
  }

  /** Each spoils the child's registration and returns what the report must name, and how to undo it. */
  type Spoil = (at: { folder: string; record: string }) => { names: string; restore?: () => void };
  const closed = (dir: string, names: string) => {
    fs.chmodSync(dir, 0o000);
    return { names, restore: () => fs.chmodSync(dir, 0o700) };
  };
  const spoils: [string, Spoil][] = [
    ['the record cannot be parsed', ({ record }) => {
      fs.writeFileSync(record, '{');
      return { names: record };
    }],
    ['a file stands where the folder was', ({ folder }) => {
      fs.rmSync(folder, { recursive: true });
      fs.writeFileSync(folder, '');
      return { names: `${folder}, which is a file, not a folder` };
    }],
    ...(MODES_BIND ? [
      ['the folder cannot be entered', ({ folder }) => closed(folder, `${folder}, which can't be examined (EACCES`)],
      ['the folder above it is closed', ({ folder }) => closed(path.dirname(folder), `${folder}, which can't be examined (EACCES`)],
    ] as [string, Spoil][] : []),
  ];

  it.each(spoils)('is reported instead of answering from the project above: %s', async (_name, spoil) => {
    const { child, folder, record } = await nested();
    const { names, restore } = spoil({ folder, record });
    const from = path.join(child, 'src');
    try {
      expect(findNearestCodeGraphRoot(from)).toBeNull();
      expect(findNearestIndex(from).missing).toContain(names);
      expect(planFrontload(from, 'who calls hello').missing).toContain(names);
      expect(resolveServerRoot(from).root).toBeNull();
      expect(missingIndexMessage(child)).toContain(record);

      const shown = await cli(['status'], from);
      expect(shown.output).toContain(names);
      expect(shown.output).not.toContain('Not initialized');
      for (const args of [['callers', 'hello'], ['query', 'hello'], ['sync']]) {
        const run = await cli(args, from);
        expect(run.status, `${args[0]}: ${run.output}`).not.toBe(0);
        expect(run.output, args[0]).toContain(names);
      }
    } finally {
      restore?.();
    }
  });

  it.runIf(MODES_BIND)('gives advice for an unreachable recorded folder that works: init --index-dir', async () => {
    const { child, folder, record } = await nested();
    const other = path.join(tmp, 'other');
    fs.chmodSync(folder, 0o000);
    try {
      const refused = await cli(['init', '--index-dir', other, child], tmp);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.output).toContain(`delete ${record} to drop the registration`);
      expect(refused.output).not.toContain('codegraph uninit');

      fs.rmSync(record);
      await ok(['init', '--index-dir', other, child, '-y'], tmp);
      expect(getCodeGraphDir(child).startsWith(other)).toBe(true);
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });

  it('refuses init where a file stands for the recorded folder, and says what to do', async () => {
    const { child, folder } = await nested();
    fs.rmSync(folder, { recursive: true });
    fs.writeFileSync(folder, '');

    const refused = await cli(['init', child, '-y'], tmp);
    expect(refused.status, refused.output).toBe(1);
    expect(refused.output).toContain(`${folder}, which is a file, not a folder. Move it away`);
    expect(refused.output).not.toMatch(/ENOTDIR|EEXIST/);

    fs.rmSync(folder);
    await ok(['init', child, '-y'], tmp);
    expect(getCodeGraphDir(child)).toBe(folder);
  });

  it('does not adopt a folder that holds a database and no marker', async () => {
    const project = makeProject();
    const indexDir = path.join(tmp, 'ix');
    const { root, folder } = externalIndexPlace(project, { indexDir });
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(folder, 'codegraph.db'), 'someone else\'s');
    const marker = path.join(folder, records.INDEX_MARKER_FILENAME);

    const refused = await cli(['init', '--index-dir', indexDir, project], tmp);
    expect(refused.status, refused.output).toBe(1);
    expect(refused.output).toContain(`${marker} is missing`);
    expect(refused.output).toContain(`write ${root} into that file`);
    expect(recordFiles()).toEqual([]);
    expect(tree(folder)).toEqual(['codegraph.db']);

    fs.rmSync(path.join(folder, 'codegraph.db'));
    await ok(['init', '--index-dir', indexDir, project, '-y'], tmp);
    expect(fs.readFileSync(marker, 'utf-8').trim()).toBe(root);
  });
});
