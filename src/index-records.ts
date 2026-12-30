/**
 * Records of projects whose index is outside the project: one file per project
 * under `~/.codegraph/indexes/`, mapping its root to the folder. A per-user file
 * rather than a setting, because hosts start the MCP server without the user's
 * shell environment.
 *
 * `directory.ts` loads this on every command: keep the imports light.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readRegularFileSync } from './file-limits';
import { FileLock } from './utils';

export interface IndexRecord {
  /** The project's canonical root. */
  root: string;
  /** Absolute folder holding its index. */
  folder: string;
}

/** A record file that exists: usable, or reported, and its project's index is then not looked for elsewhere. */
export type IndexRecordEntry =
  | { file: string; record: IndexRecord; problem?: undefined }
  | { file: string; record?: undefined; problem: string };

/** File in an external index folder that names the project it belongs to. */
export const INDEX_MARKER_FILENAME = 'project-root';

export function indexRecordsDir(): string {
  let home = '';
  try {
    home = os.homedir(); // throws without `HOME` and a passwd entry
  } catch {
    // no home
  }
  // Without a home (or with an empty or relative one) there are no records, and
  // nothing can be read or made under the null device.
  return path.join(path.isAbsolute(home) ? home : os.devNull, '.codegraph', 'indexes');
}

/**
 * Where external indexes go unless `--index-dir` says otherwise. Windows stays
 * out of `%LOCALAPPDATA%\codegraph`, which is the install folder that
 * `codegraph uninstall` removes whole.
 */
export function defaultIndexParent(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(local, 'codegraph-data', 'indexes');
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', 'codegraph', 'indexes');
  }
  // The XDG spec says to ignore a relative value.
  const data = env.XDG_DATA_HOME && path.posix.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.posix.join(home, '.local', 'share');
  return path.posix.join(data, 'codegraph', 'indexes');
}

/** The hash that names a project's record and its default folder. */
export function indexKey(root: string): string {
  // `crypto` is the slowest builtin to load; only a user with records pays it.
  const { createHash } = require('crypto') as typeof import('crypto');
  return createHash('sha256').update(root).digest('hex').slice(0, 16);
}

const cache = new Map<string, { stamp: string; entry: IndexRecordEntry }>();

/** Why the records folder itself can't be used, or null when it can or isn't there. */
function recordsFolderProblem(dir: string): IndexRecordEntry | null {
  if (!fs.existsSync(dir)) return null;
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    fs.readdirSync(dir);
    return null;
  } catch (err) {
    return { file: dir, problem: `Cannot read the index records folder ${dir}: ${(err as Error).message}` };
  }
}

/**
 * The record of the project at `root` (already canonical), or null when it has
 * none. Never changes the file. Parsed once per version of the file: this runs
 * on every tool call and in lock polls. A file that could not be read is tried
 * again next time: permissions and open-file limits change without the file.
 */
export function readIndexRecord(root: string, dir: string = indexRecordsDir()): IndexRecordEntry | null {
  const file = path.join(dir, `${indexKey(root)}.json`);
  let stamp: string;
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return recordsFolderProblem(dir) ?? { file, problem: (err as Error).message };
  }
  const cached = cache.get(file);
  if (cached?.stamp === stamp) return cached.entry;
  let content: string;
  try {
    content = readRegularFileSync(file, 'utf-8');
  } catch (err) {
    // Removed since the `stat` above.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { file, problem: (err as Error).message };
  }
  const entry = parseRecord(file, content);
  cache.set(file, { stamp, entry });
  return entry;
}

function parseRecord(file: string, content: string): IndexRecordEntry {
  let value: Partial<IndexRecord> | null;
  try {
    value = JSON.parse(content);
  } catch (err) {
    return { file, problem: (err as Error).message };
  }
  const { root, folder } = value ?? {};
  if (typeof root !== 'string' || typeof folder !== 'string' || !path.isAbsolute(root) || !path.isAbsolute(folder)) {
    return { file, problem: 'it must hold an absolute "root" and an absolute "folder"' };
  }
  return { file, record: { root, folder } };
}

/**
 * Every record file in `dir`, usable or not. A folder that can't be read is one
 * unusable entry naming it, so that no message or listing throws over it.
 */
export function listIndexRecords(dir: string = indexRecordsDir()): IndexRecordEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    const problem = recordsFolderProblem(dir);
    return problem ? [problem] : [];
  }
  return names
    .filter((n) => /^[0-9a-f]{16}\.json$/.test(n))
    .sort()
    .map((n) => {
      const file = path.join(dir, n);
      try {
        return parseRecord(file, readRegularFileSync(file, 'utf-8'));
      } catch (err) {
        return { file, problem: (err as Error).message };
      }
    });
}

/** Where the record of the project at `root` (already canonical) is kept. */
export function indexRecordFile(root: string, dir: string = indexRecordsDir()): string {
  return path.join(dir, `${indexKey(root)}.json`);
}

/**
 * Point the project's record at another folder, over whatever it says now. Only
 * `move` and `relink` do this; opting in never overwrites ({@link writeIndexRecord}).
 */
export function replaceIndexRecord(record: IndexRecord, dir: string = indexRecordsDir()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = indexRecordFile(record.root, dir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  writeSynced(tmp, JSON.stringify(record, null, 2) + '\n', 0o600);
  try {
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Create `file` with `content` and get it to the disk, or leave nothing there. */
function writeSynced(file: string, content: string, mode?: number): void {
  const fd = fs.openSync(file, 'wx', mode);
  let written = false;
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    written = true;
  } finally {
    fs.closeSync(fd);
    if (!written) fs.rmSync(file, { force: true });
  }
}

/**
 * Whether the file system of `dir` keeps permission bits. A Windows drive under
 * WSL and most network mounts show every folder as open whatever it was made as.
 */
function keepsModes(dir: string): boolean {
  let probe: string;
  try {
    probe = fs.mkdtempSync(path.join(dir, '.codegraph-mode-')); // made 0700
  } catch {
    return true;
  }
  try {
    return (fs.statSync(probe).mode & 0o077) === 0;
  } finally {
    fs.rmdirSync(probe);
  }
}

/**
 * The index holds the project's source, and the folder's name is predictable:
 * one that was there already may be another user's. Windows has no such bits.
 */
function assertPrivateFolder(folder: string): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const st = fs.statSync(folder);
  if (fs.lstatSync(folder).uid !== uid || st.uid !== uid) {
    throw new Error(`${folder} already exists and belongs to another user. Choose another folder with --index-dir.`);
  }
  if ((st.mode & 0o077) !== 0 && keepsModes(path.dirname(folder))) {
    throw new Error(
      `${folder} already exists and other users can get into it. ` +
        `Run "chmod 700 '${folder}'" if it is yours, or choose another folder with --index-dir.`
    );
  }
}

/** How a refusal over the folder's marker is put right, when the folder is this project's after all. */
export function markerText(folder: string, root: string): string {
  return `write ${root} into ${path.join(folder, INDEX_MARKER_FILENAME)}`;
}

/** What {@link writeIndexMarker} leaves when it is killed before the rename. */
export const INDEX_MARKER_TMP = /^project-root\.\d+\.tmp$/;

/** Write the folder's marker whole: a crash leaves the old one or the new one. */
export function writeIndexMarker(folder: string, root: string): void {
  const marker = path.join(folder, INDEX_MARKER_FILENAME);
  const tmp = `${marker}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  try {
    writeSynced(tmp, `${root}\n`);
    fs.renameSync(tmp, marker);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Is the marker's content empty or only part of the one for `root`? */
function isPartOf(held: string, root: string): boolean {
  return held.replace(/\r?\n$/, '') !== root && `${root}\n`.startsWith(held);
}

/**
 * Is `folder` nothing but a marker that is empty or part of the one for `root`?
 * With nothing else there to lose, it may be written again.
 */
export function isBareCutMarker(folder: string, root: string): boolean {
  const marker = path.join(folder, INDEX_MARKER_FILENAME);
  if (!fs.existsSync(marker) || !isPartOf(readRegularFileSync(marker, 'utf-8'), root)) return false;
  return fs.readdirSync(folder).every((name) => name === INDEX_MARKER_FILENAME || INDEX_MARKER_TMP.test(name));
}

/**
 * Create an external index folder, private to the user, with its marker. Throws
 * when the marker there does not name this project: the folder's name comes from
 * the path, which a relinked index keeps.
 */
export function makeIndexFolder(folder: string, root: string): void {
  // Nothing is returned when the folder was there already.
  if (fs.mkdirSync(folder, { recursive: true, mode: 0o700 }) === undefined) assertPrivateFolder(folder);
  const marker = path.join(folder, INDEX_MARKER_FILENAME);
  const held = fs.existsSync(marker) ? readRegularFileSync(marker, 'utf-8') : null;
  // A database without a marker may be anyone's: it is not adopted.
  const unmarked = held === null && !!fs.statSync(path.join(folder, 'codegraph.db'), { throwIfNoEntry: false })?.size;
  if (!unmarked && (held === null || isBareCutMarker(folder, root))) {
    writeIndexMarker(folder, root);
    return;
  }
  if (held?.replace(/\r?\n$/, '') === root) return;
  if (held === null || isPartOf(held, root)) {
    throw new Error(
      `${marker} is ${held === null ? 'missing' : 'empty or cut short'}, so it does not say whose index ${folder} holds. ` +
        `If it is this project's, write ${root} into that file. Nothing was changed.`
    );
  }
  throw new Error(
    `${folder} holds the index of another project, ${held.trim()} (its ${INDEX_MARKER_FILENAME} file). ` +
      `Nothing was changed. If it is this project's, write ${root} into that file; otherwise choose another place with --index-dir.`
  );
}

/** How long a writer waits for another one to finish publishing its record. */
const CLAIM_WAIT_MS = 5_000;

/**
 * Put `tmp` in place as the record unless a usable one stands, one writer at a
 * time. The rename is atomic, so no reader finds the record half written.
 */
function publishClaimed(tmp: string, file: string, record: IndexRecord, dir: string): IndexRecord {
  const claim = new FileLock(`${file}.claim`);
  const end = Date.now() + CLAIM_WAIT_MS;
  for (;;) {
    try {
      claim.acquire();
      break;
    } catch (err) {
      if (Date.now() > end) {
        throw new Error(
          `Another process is registering this project's index. If none is, delete ${file}.claim: ${(err as Error).message}`
        );
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const standing = readIndexRecord(record.root, dir);
    if (standing?.record) return standing.record;
    fs.renameSync(tmp, file);
    return record;
  } finally {
    claim.release();
  }
}

/**
 * Register `record`, and return the record that stands: of two processes doing
 * this at once the first one's wins. A record that can't be used is replaced.
 *
 * `prepare` runs after the records folder has proved writable and before the
 * record is visible, so a failure on either side leaves nothing registered.
 */
export function writeIndexRecord(
  record: IndexRecord,
  prepare: () => void,
  dir: string = indexRecordsDir()
): IndexRecord {
  const file = path.join(dir, `${indexKey(record.root)}.json`);
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const content = JSON.stringify(record, null, 2) + '\n';
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeSynced(tmp, content, 0o600);
  } catch (err) {
    throw new Error(`Cannot write the index record in ${dir}: ${(err as Error).message}`);
  }
  try {
    prepare();
    try {
      fs.linkSync(tmp, file);
      return record;
    } catch {
      // A record is there already, or the file system has no hard links.
      return publishClaimed(tmp, file, record, dir);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
