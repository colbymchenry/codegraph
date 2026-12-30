/**
 * What can be done to an index that already exists: move it between the project
 * and an external folder, connect it to a moved project, and list or prune the
 * external ones.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { DatabaseConnection, removeDatabaseFiles } from './db';
import { QueryBuilder } from './db/queries';
import { createDatabase } from './db/sqlite-adapter';
import {
  canonicalProjectRoot,
  choosesWindowsSharedDir,
  ensureGitignore,
  classifyFolder,
  classifyRecord,
  folderProblemMessage,
  unreadableRecordRefusal,
  folderSize,
  foreignFolderReason,
  hasMoveLeftovers,
  holdsDatabase,
  indexRecordRoot,
  insideIndexDir,
  isCodeGraphDataDir,
  isCodeGraphDatabase,
  isCodeGraphFile,
  inspectCodeGraphRemovalSchema,
  assertVerifiedDatabase,
  isCodeGraphGitignore,
  isInitialized,
  isWindowsSharedDir,
  locateDataDir,
  markerNames,
  mayRemove,
  missingIndexMessage,
  removeCodeGraphFiles,
  removeFolderIfEmpty,
  withRelinkHint,
} from './directory';
import {
  externalIndexPlace,
  fileSystemWarnings,
  isRecordedPlace,
  placeOption,
  type FileSystemProbe,
} from './external-index';
import {
  indexKey,
  indexRecordFile,
  indexRecordsDir,
  INDEX_MARKER_FILENAME,
  type IndexRecord,
  listIndexRecords,
  isBareCutMarker,
  makeIndexFolder,
  markerText,
  readIndexRecord,
  replaceIndexRecord,
  writeIndexMarker,
} from './index-records';
import { readRegularFileSync } from './file-limits';
import { isProcessAlive } from './mcp/daemon-registry';
import { holdForRemoval, isRebuildInProgress } from './mcp/writer-lock';
import { escapesRoot, FileLock } from './utils';

const DB = 'codegraph.db';
const COPY_SUFFIX = '.move.tmp';

/** Do two paths name one place, links and casing aside? */
function samePath(a: string, b: string): boolean {
  return canonicalProjectRoot(a) === canonicalProjectRoot(b);
}

function isDirectory(p: string): boolean {
  return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function isFile(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
}

function isLink(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** The saved trails of a data folder, as paths relative to it. */
function trailsIn(dir: string): string[] {
  const trails = path.join(dir, 'ui', 'trails');
  if (isLink(path.join(dir, 'ui')) || isLink(trails) || !isDirectory(trails)) return [];
  // In a `CODEGRAPH_DIR` of the user's, only what the viewer wrote is taken.
  const external = isFile(path.join(dir, INDEX_MARKER_FILENAME));
  return fs.readdirSync(trails, { withFileTypes: true }).flatMap((entry) => {
    const rel = `ui/trails/${entry.name}`;
    return entry.name.endsWith('.json') && entry.isFile() && mayRemove(dir, rel, entry, external) ? [rel] : [];
  });
}

/** How long to wait, on Windows, for a reader (an open viewer) to close a database being removed. */
const HELD_DB_RETRY_MS = 10_000;

function removeDatabase(dir: string): void {
  removeDatabaseFiles(path.join(dir, DB), { heldRetryMs: HELD_DB_RETRY_MS });
}

/** Remove an emptied folder. By now the work is done, so a failure is only worth a note. */
function dropEmptyFolder(dir: string, notes: string[]): void {
  if (!isDirectory(dir) || isLink(dir)) return;
  try {
    removeFolderIfEmpty(dir);
  } catch (err) {
    notes.push(`The folder ${dir} is empty but could not be removed: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// move
// ---------------------------------------------------------------------------

export interface MoveTarget {
  /** False: back into the project. */
  external: boolean;
  /** `--index-dir`: the folder to put the index folder in. */
  indexDir?: string;
}

/**
 * Out: `made` (the folder), `recorded`, `copied`, `renamed`, `switched` (the
 * database inside is gone), `cleaned`. In: `copied`, `renamed`, `cleared`,
 * `unrecorded`.
 */
export type MoveStep =
  | 'made'
  | 'recorded'
  | 'copied'
  | 'renamed'
  | 'switched'
  | 'cleared'
  | 'unrecorded'
  | 'cleaned';

export interface MoveOptions {
  probe?: FileSystemProbe;
  /** The plan the user agreed to: if the move would differ by now, nothing is moved. */
  confirmed?: MovePlan;
  /** For tests: called after each step; throwing there fails the move. */
  afterStep?: (step: MoveStep) => void;
}

export interface MovePlan {
  from: string;
  to: string;
  /**
   * An external index on record that an index inside the project hides: moving
   * out replaces it, moving in removes it. It is what an interrupted move
   * leaves, too.
   */
  older?: string;
  /** The database has moved out; what stayed in the project is still to clear. */
  finish?: boolean;
}

export interface MoveResult {
  from: string;
  to: string;
  warnings: string[];
  /** What keeps `from`: entries CodeGraph did not create, or a `.gitignore` shared by a hard link. */
  remaining: string[];
}

/**
 * Hold the records of these projects against `move`, `relink` and `prune`, in
 * this process and others. Returns what lets go.
 */
function holdRecords(roots: string[]): () => void {
  fs.mkdirSync(indexRecordsDir(), { recursive: true, mode: 0o700 });
  const held: FileLock[] = [];
  const release = (): void => {
    for (const lock of held) lock.release();
  };
  try {
    for (const key of [...new Set(roots.map(indexKey))].sort()) {
      const file = path.join(indexRecordsDir(), `${key}.move.lock`);
      const lock = new FileLock(file);
      try {
        lock.acquire();
      } catch (err) {
        const { code, message } = err as NodeJS.ErrnoException;
        // A system error carries a code; a live holder is refused without one.
        if (code) throw new Error(`Cannot take the lock ${file}: ${message}. Nothing was changed.`);
        const pid = /\(PID (\d+)\)/.exec(message)?.[1];
        throw new Error(
          `Another "codegraph move", "relink" or "indexes --prune" of this project is running${pid ? ` (PID ${pid})` : ''}. ` +
            `Nothing was changed. If none is, delete ${file}.`
        );
      }
      held.push(lock);
    }
  } catch (err) {
    release();
    throw err;
  }
  return release;
}

/** Throws unless the folder on record can be written to or cleared, as this project's. */
function assertRecordedFolder(projectRoot: string, root: string, folder: string, inUse: boolean): void {
  const state = classifyFolder(folder, projectRoot);
  const refuse = (why: string): Error => new Error(`${why} Nothing was moved.`);
  if (state.kind === 'unreachable') throw refuse(folderProblemMessage(projectRoot, state));
  if (state.kind === 'missing') {
    throw refuse(
      `This project is registered with an index in ${folder}, which is missing (its drive may not be mounted). ` +
        `Mount it, or delete ${indexRecordFile(root)} to drop it.`
    );
  }
  if (isLink(folder)) throw refuse(`${folder} is a link, so CodeGraph does not move what it points to.`);
  if (state.kind === 'file') throw refuse(folderProblemMessage(projectRoot, state));
  const other = usableRecords().find((r) => r.root !== root && samePath(r.folder, folder));
  if (other) {
    throw refuse(
      `${folder} is also registered to ${other.root}, so moving would take that project's index. ` +
        `Run "codegraph indexes", and delete the record you do not want: ${indexRecordFile(root)} or ${other.file}.`
    );
  }
  // Whoever has the index in use open steps aside when the project is held.
  const pid = inUse ? null : liveHolder(folder, process.pid);
  if (pid !== null) throw refuse(`A running process (PID ${pid}) is using ${folder}. Stop it first.`);
  // Emptied of its marker and database by a move that was killed, or else not ours.
  if (state.kind !== 'usable' && (isFile(path.join(folder, INDEX_MARKER_FILENAME)) || isFile(path.join(folder, DB)))) {
    throw refuse(foreignFolderReason(folder, projectRoot));
  }
}

/** Throws unless a folder no record of this project names can take its index. */
function assertFreeFolder(to: string, root: string): void {
  if (isLink(to)) throw new Error(`${to} is a link, so CodeGraph does not move an index into it. Nothing was moved.`);
  const at = fs.statSync(to, { throwIfNoEntry: false });
  if (!at) return;
  if (!at.isDirectory()) throw new Error(`${to} is a file, not a folder. Nothing was moved.`);
  // What a move killed before its record leaves is ours to use again.
  const theirs = isFile(path.join(to, INDEX_MARKER_FILENAME)) && !markerNames(to, root) && !isBareCutMarker(to, root);
  const held = fs.readdirSync(to).filter(
    (name) => theirs || name === DB || (name !== 'ui' && !isCodeGraphFile(name))
  );
  if (held.length > 0) {
    throw new Error(`${to} already holds files (${held.sort().join(', ')}). Nothing was moved.`);
  }
}

/** Throws when `codegraph index` still has to finish the index in `dir`. */
function assertIndexFinished(projectRoot: string, dir: string): void {
  let unfinished: boolean;
  try {
    const db = DatabaseConnection.open(path.join(dir, DB), { readOnly: true });
    try {
      const queries = new QueryBuilder(db.getDb());
      const state = queries.getMetadata('index_state');
      unfinished = state === null ? queries.getLastIndexedAt() === null : state !== 'complete';
    } finally {
      db.close();
    }
  } catch {
    return; // A database that can't be read is reported by the copy.
  }
  if (unfinished) {
    throw new Error(
      `The index in ${dir} is still being built, or its last run did not finish. Nothing was moved. ` +
        `Wait for it, or run "codegraph index" in ${projectRoot}.`
    );
  }
}

/** What {@link moveIndex} would do. Throws when it would refuse; changes nothing. */
export function planMove(projectRoot: string, target: MoveTarget): MovePlan {
  if (choosesWindowsSharedDir(projectRoot)) {
    throw new Error(
      `CODEGRAPH_DIR names the folder CodeGraph on Windows uses here, and "codegraph move" does not touch it. ` +
        `Nothing was moved. Unset CODEGRAPH_DIR, then run the command again.`
    );
  }
  const plan = destinationOf(projectRoot, target);
  // Every trail a move writes goes under `to`.
  for (const dir of [path.join(plan.to, 'ui'), path.join(plan.to, 'ui', 'trails')]) {
    if (isLink(dir)) throw new Error(`${dir} is a link, so CodeGraph does not write trails through it. Nothing was moved.`);
  }
  if (!target.external && locateDataDir(projectRoot).external) {
    const ours = new Set(trailsIn(plan.to));
    const theirs = trailsIn(plan.from).find(
      (trail) => !ours.has(trail) && fs.lstatSync(path.join(plan.to, trail), { throwIfNoEntry: false })
    );
    if (theirs) {
      throw new Error(`${path.join(plan.to, theirs)} is not a trail CodeGraph wrote, and the move would overwrite it. Nothing was moved.`);
    }
  }
  // A rebuild that announces itself is refused when the project is held.
  if (!isRebuildInProgress(projectRoot)) assertIndexFinished(projectRoot, locateDataDir(projectRoot).dir);
  return plan;
}

function destinationOf(projectRoot: string, target: MoveTarget): MovePlan {
  // A bad `--index-dir` is reported as itself, before anything about the index.
  const asked = target.external && target.indexDir !== undefined
    ? externalIndexPlace(projectRoot, { indexDir: target.indexDir }).folder
    : undefined;
  // Before anything holds the project, which would make a missing folder again.
  const missing = missingIndexMessage(projectRoot);
  if (missing) throw new Error(missing);
  const current = locateDataDir(projectRoot);
  if (!isInitialized(projectRoot)) {
    throw new Error(withRelinkHint(`No CodeGraph index in ${current.dir}. Nothing was moved.`, projectRoot));
  }
  const root = indexRecordRoot(projectRoot);
  // Also behind an index inside: a new record never goes over an unreadable one.
  const record = classifyRecord(projectRoot);
  if (record.kind === 'unreadable') {
    throw new Error(unreadableRecordRefusal(projectRoot, record, 'Nothing was moved.'));
  }
  const recorded = 'folder' in record ? record.folder : undefined;
  const inside = current.external ? insideIndexDir(projectRoot) : current.dir;
  for (const dir of [current.dir, inside]) {
    if (isLink(dir)) throw new Error(`${dir} is a link, so CodeGraph does not move what it points to. Nothing was moved.`);
  }
  const already = new Error(`The index of ${projectRoot} is already in ${current.dir}.`);
  if (recorded !== undefined) assertRecordedFolder(projectRoot, root, recorded, current.external);
  if (!target.external) {
    if (current.external) return { from: current.dir, to: inside };
    if (recorded === undefined) throw already;
    return { from: recorded, to: current.dir, older: recorded };
  }

  if (!current.external && isWindowsSharedDir(projectRoot, path.basename(current.dir))) {
    throw new Error(
      `${current.dir} may be the index CodeGraph on Windows uses, and locks do not hold between Windows and WSL, ` +
        `so "codegraph move" does not take an index out of it. Nothing was moved. ` +
        `Run "codegraph init ${placeOption(target.indexDir, asked ?? '')}" in ${projectRoot} instead: ` +
        `it builds an index for WSL outside the project, and leaves ${current.dir} to Windows. Its saved trails stay there.`
    );
  }
  const place = asked ?? recorded ?? externalIndexPlace(projectRoot).folder;
  if (recorded !== undefined && !isRecordedPlace(recorded, place)) {
    throw new Error(
      `This project is registered with an index in ${recorded}, not in ${place}. To move elsewhere, run ` +
        `"codegraph move --internal", then "codegraph move --index-dir "${path.dirname(place)}"", in ${projectRoot}. ` +
        `Or run "codegraph uninit" to remove the project's index. Nothing was moved.`
    );
  }
  const to = recorded ?? place;
  if (current.external) {
    const left = hasMoveLeftovers(projectRoot);
    if (!left) throw already;
    return { from: left, to: current.dir, finish: true };
  }
  if (recorded === undefined) assertFreeFolder(to, root);
  return { from: current.dir, to, ...(recorded !== undefined ? { older: recorded } : {}) };
}

/** Get `tmp` to the disk. */
function flush(tmp: string): void {
  const fd = fs.openSync(tmp, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Put `content` at `target` through a temporary name beside it. */
function writeThrough(target: string, content: Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + COPY_SUFFIX;
  // Never through a link left under that name.
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  flush(tmp);
  fs.renameSync(tmp, target);
}

// A database is read as a file only by another process: closing any descriptor
// on one drops every POSIX lock this process holds on it.
const COPY_FILE = `require('fs').copyFileSync(process.argv[1], process.argv[2])`;

/**
 * Fold the write-ahead log into the database and run `use` while nothing can
 * commit, so the file alone is the whole database.
 */
function withSettledDatabase<T>(file: string, use: () => T): T {
  const busy = (): Error => new Error(`${file} is being used by another process; try again.`);
  const { db } = createDatabase(file);
  try {
    db.pragma('busy_timeout = 5000');
    // A commit between the checkpoint and the lock puts it back in the log.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) throw busy();
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch (err) {
        const code = (err as { errcode?: number }).errcode;
        // SQLITE_BUSY or SQLITE_LOCKED, extended codes included.
        if (code !== undefined && [5, 6].includes(code & 0xff)) throw busy();
        throw err;
      }
      try {
        if (!fs.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size) return use();
      } finally {
        db.exec('ROLLBACK');
      }
    }
    throw busy();
  } finally {
    db.close();
  }
}

/** Copy the database, byte for byte, to `tmp`. */
function copyDatabase(source: string, tmp: string): void {
  fs.rmSync(tmp, { force: true });
  withSettledDatabase(source, () =>
    execFileSync(process.execPath, ['-e', COPY_FILE, source, tmp], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
  );
  flush(tmp);
}

/** A trail's bytes, or null when there is no such file. */
function readTrail(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function sameContent(a: Buffer | null, b: Buffer | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}

/**
 * Merge the trails of `from` into `to`, the data folder that stays, and remove
 * them from `from`: where both have one, `to`'s version wins. `copied` is what
 * was just carried over: the viewer takes no lock, so a trail can have changed
 * at `from` since, and that change follows unless `to`'s has changed too.
 */
function settleTrails(from: string, to: string, copied = new Map<string, Buffer>()): void {
  for (const trail of new Set([...copied.keys(), ...trailsIn(from)])) {
    const source = path.join(from, trail);
    const target = path.join(to, trail);
    const now = readTrail(source);
    const was = copied.get(trail) ?? null;
    if (!sameContent(now, was) && sameContent(readTrail(target), was)) {
      if (now === null) fs.rmSync(target, { force: true });
      else writeThrough(target, now);
    }
    if (now !== null) fs.rmSync(source, { force: true });
  }
}

/**
 * Merge the trails of a data folder that is not the index into the one that is,
 * and remove CodeGraph's files from it. Returns what else is in it.
 */
function retire(folder: string, stays: string, external: boolean, copied?: Map<string, Buffer>): string[] {
  settleTrails(folder, stays, copied);
  // Without its marker nothing says an external folder's files are ours.
  if (external && !isFile(path.join(folder, INDEX_MARKER_FILENAME))) return [];
  removeDatabase(folder);
  // In the project, a `.gitignore` shared by hard link is the user's doing.
  return removeCodeGraphFiles(folder, external, undefined, !external);
}

/**
 * Put a copy of the index in `from` at `to`, the database last and by rename.
 * Takes back what it wrote if it fails; what it wrote over is added to
 * `replaced`. Returns the trails it carried over.
 */
function copyIndex(from: string, to: string, step: (step: MoveStep) => void, replaced: string[]): Map<string, Buffer> {
  const written: string[] = [];
  const writes = (file: string): string => {
    if (!fs.existsSync(file)) written.push(file);
    return file;
  };
  const db = path.join(to, DB);
  const tmp = db + COPY_SUFFIX;
  try {
    const gitignore = path.join(to, '.gitignore');
    // Where there is none, the index's own comes along: it may be the local-only one.
    let own: string | undefined;
    if (!fs.lstatSync(gitignore, { throwIfNoEntry: false })) {
      const ownGitignore = path.join(from, '.gitignore');
      try {
        if (isFile(ownGitignore) && isCodeGraphGitignore(ownGitignore)) {
          own = readRegularFileSync(ownGitignore, 'utf-8');
        }
      } catch { /* one that can't be read: the default */ }
    }
    if (!ensureGitignore(gitignore, own, () => { written.push(gitignore); })) {
      throw new Error(`Could not create ${gitignore}.`);
    }

    // First what is likeliest to fail, before anything there is written over.
    copyDatabase(path.join(from, DB), tmp);
    step('copied');
    const trails = new Map<string, Buffer>();
    let overwrote = false;
    for (const trail of trailsIn(from)) {
      const content = readTrail(path.join(from, trail));
      if (content === null) continue;
      const target = path.join(to, trail);
      const there = readTrail(target);
      writeThrough(writes(target), content);
      if (there && !there.equals(content) && !overwrote) {
        overwrote = true;
        replaced.push('saved trails');
      }
      trails.set(trail, content);
    }
    // An older database there, and a log that is not this one's.
    if (holdsDatabase(to)) replaced.push('the older database');
    removeDatabase(to);
    fs.renameSync(tmp, db);
    return trails;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    for (const file of written) fs.rmSync(file, { force: true });
    for (const dir of [path.join(to, 'ui', 'trails'), path.join(to, 'ui')]) {
      if (isDirectory(dir) && !isLink(dir)) removeFolderIfEmpty(dir);
    }
    throw err;
  }
}

/**
 * Move the project's index without indexing again. The copy is complete and in
 * place before the old database goes, and the record is written before the copy,
 * while the index inside still wins over it, so at every instant exactly one
 * whole index is found. Nothing about a move is saved: running it again after
 * it was killed starts over from the index in use.
 *
 * The caller holds the project (no daemon, the writer and rebuild slots), as
 * `codegraph move` does.
 */
export function moveIndex(projectRoot: string, target: MoveTarget, options: MoveOptions = {}): MoveResult {
  const step = options.afterStep ?? ((): void => {});
  planMove(projectRoot, target);
  const root = indexRecordRoot(projectRoot);
  const releaseRecord = holdRecords([root]);
  try {
    const plan = planMove(projectRoot, target);
    if (options.confirmed && !isDeepStrictEqual(plan, options.confirmed)) {
      throw new Error(
        'What "codegraph move" would do has changed since it was confirmed. Nothing was moved. Run it again.'
      );
    }
    const { from, to, older, finish } = plan;
    const current = locateDataDir(projectRoot);
    // Held against a sync; the lock file leaves with the folder's other files.
    const writing = new FileLock(path.join(current.dir, 'codegraph.lock'));
    writing.acquire();
    const notes: string[] = [];
    /** The index is where it was asked to be; only clearing up is left. */
    let switched = Boolean(finish);
    let made = false;
    let recorded = false;
    /** The whole copy is at `to`. */
    let placed = false;
    const replaced: string[] = [];
    try {
      if (finish) {
        const remaining = retire(from, to, false);
        step('cleaned');
        dropEmptyFolder(from, notes);
        return { from, to, warnings: notes, remaining };
      }
      if (!target.external && !current.external) {
        // `from` is the older external index; the one inside stays.
        switched = true;
        const remaining = retire(from, to, true);
        step('cleared');
        fs.rmSync(indexRecordFile(root), { force: true });
        step('unrecorded');
        dropEmptyFolder(from, notes);
        return { from, to, warnings: notes, remaining };
      }

      if (target.external) {
        made = !fs.existsSync(to);
        makeIndexFolder(to, root);
        step('made');
        if (older === undefined) {
          replaceIndexRecord({ root, folder: to });
          recorded = true;
        }
        step('recorded');
        const trails = copyIndex(from, to, step, replaced);
        placed = true;
        step('renamed');
        removeDatabase(from);
        switched = true;
        step('switched');
        const remaining = retire(from, to, false, trails);
        step('cleaned');
        dropEmptyFolder(from, notes);
        return { from, to, remaining, warnings: [...notes, ...fileSystemWarnings(to, options.probe)] };
      }

      made = !fs.existsSync(to);
      fs.mkdirSync(to, { recursive: true });
      const trails = copyIndex(from, to, step, replaced);
      switched = true;
      step('renamed');
      const remaining = retire(from, to, true, trails);
      step('cleared');
      fs.rmSync(indexRecordFile(root), { force: true });
      step('unrecorded');
      dropEmptyFolder(from, notes);
      return { from, to, warnings: notes, remaining };
    } catch (err) {
      const now = locateDataDir(projectRoot).dir;
      let left = '';
      try {
        // A new folder stays only once a record names it and it holds the index.
        if (!switched && !(holdsDatabase(to) && readIndexRecord(root)?.record?.folder === to)) {
          if (recorded) fs.rmSync(indexRecordFile(root), { force: true });
          if (made && isDirectory(to)) {
            removeCodeGraphFiles(to, target.external);
            removeFolderIfEmpty(to);
          }
        }
      } catch (cleanup) {
        left = ` Removing what the move had made failed too (${(cleanup as Error).message}).`;
      }
      const reason = err instanceof Error ? err.message : String(err);
      let next = 'The move was not made.';
      if (switched) {
        // A move out that had nothing but its `.gitignore` left to clear is over.
        // The locks held now are gone by the time of another run.
        const over = target.external && !hasMoveLeftovers(projectRoot, ['codegraph.lock', 'writer.pid', 'rebuild.pid']);
        next = over ? 'The move is complete.' : 'Run the command again to finish.';
      }
      let message = `${reason}${left} The index is in ${now}. ${next}`;
      if (!switched && placed && holdsDatabase(to)) message += ` A copy of it is also in ${to}.`;
      if (!switched && replaced.length > 0) message += ` Already replaced in ${to}: ${replaced.join(' and ')}.`;
      throw new Error(message);
    } finally {
      writing.release();
    }
  } finally {
    releaseRecord();
  }
}

// ---------------------------------------------------------------------------
// relink
// ---------------------------------------------------------------------------

/** `p` with the links in its existing part resolved: an old project root may be gone. */
function resolveExisting(p: string): string {
  const parent = path.dirname(p);
  if (parent === p || fs.existsSync(p)) return canonicalProjectRoot(p);
  return path.join(resolveExisting(parent), path.basename(p));
}

function* parentsOf(dir: string): Generator<string> {
  for (let child = dir, parent = path.dirname(dir); parent !== child; child = parent, parent = path.dirname(parent)) {
    yield parent;
  }
}

/** Every usable record, with its file. */
function usableRecords(): (IndexRecord & { file: string })[] {
  return listIndexRecords().flatMap((e) => (e.record ? [{ file: e.file, ...e.record }] : []));
}

export interface RelinkOptions {
  /** The project path is only where the command ran, not one the user named. */
  fromCwd?: boolean;
}

/**
 * Point an external index at a project that moved or was renamed. `from` is the
 * old project path or the index folder. Returns the root that was recorded and
 * the folder, which is not renamed.
 */
export function relinkIndex(from: string, projectRoot: string, options: RelinkOptions = {}): IndexRecord {
  if (!isDirectory(projectRoot)) throw new Error(`${projectRoot} is not a folder.`);
  const given = path.resolve(from);
  const resolved = indexRecordRoot(resolveExisting(given));
  const find = (records: IndexRecord[]): { byRoot?: IndexRecord; folder: string } => {
    const byRoot = records.find((r) => r.root === given || r.root === resolved);
    return { byRoot, folder: byRoot?.folder ?? given };
  };
  // An unreadable records folder is no sign that there is no record.
  const unreadable = listIndexRecords().find((e) => e.file === indexRecordsDir());
  if (unreadable?.problem !== undefined) {
    throw new Error(unreadableRecordRefusal(projectRoot, { file: unreadable.file, problem: unreadable.problem }, 'Nothing was changed.'));
  }
  const before = usableRecords();
  const { byRoot, folder } = find(before);
  if (!isCodeGraphDatabase(path.join(folder, DB))) {
    throw new Error(
      byRoot
        ? `There is no CodeGraph index in ${folder}, where ${byRoot.root} kept it.`
        : `${given} has no recorded external index, and there is no CodeGraph index in it.`
    );
  }
  if (!escapesRoot(path.relative(canonicalProjectRoot(projectRoot), canonicalProjectRoot(folder)))) {
    throw new Error(`${folder} is inside ${projectRoot}; an external index is outside its project.`);
  }
  const real = canonicalProjectRoot(folder);
  if (isCodeGraphDataDir(path.basename(real))) {
    throw new Error(`${folder} is the data folder of the project in ${path.dirname(real)}, not an external index. Nothing was changed.`);
  }
  if (!isFile(path.join(folder, INDEX_MARKER_FILENAME))) {
    throw new Error(
      `${folder} has no marker file (${INDEX_MARKER_FILENAME}), so CodeGraph did not make it for an external index. ` +
        `Nothing was changed. If it did, write the old project's path into ${path.join(folder, INDEX_MARKER_FILENAME)}.`
    );
  }

  const root = indexRecordRoot(projectRoot);
  // Only a guess from the current directory: a nested project that was named is meant.
  for (const parent of options.fromCwd ? parentsOf(root) : []) {
    if (isInitialized(parent) || missingIndexMessage(parent)) {
      throw new Error(`${projectRoot} is inside ${parent}, which has an index of its own. Nothing was changed.`);
    }
  }
  const namingFolder = (records: (IndexRecord & { file: string })[]) =>
    records.filter((r) => r.root !== root && samePath(r.folder, folder));
  const oldRoot = byRoot?.root ?? namingFolder(before)[0]?.root;
  if (options.fromCwd && oldRoot && path.basename(oldRoot) !== path.basename(root)) {
    const named = [...parentsOf(root)].find((parent) => path.basename(parent) === path.basename(oldRoot));
    if (named) {
      throw new Error(
        `${projectRoot} is inside ${named}, which has the old project's name. Nothing was changed. If that is the ` +
          `project, run: codegraph relink "${given}" "${named}"; to use this folder, pass it as the path.`
      );
    }
  }

  const release = holdRecords([root, ...(byRoot ? [byRoot.root] : []), ...namingFolder(before).map((r) => r.root)]);
  try {
    const records = usableRecords();
    if (find(records).folder !== folder) throw new Error(`The records changed meanwhile. Nothing was changed.`);
    const pid = liveHolder(folder);
    if (pid !== null) {
      throw new Error(`A running process (PID ${pid}) is using ${folder}. Stop it first. Nothing was changed.`);
    }
    const owners = namingFolder(records);
    const current = classifyRecord(projectRoot);
    if (current.kind === 'unreadable') {
      throw new Error(unreadableRecordRefusal(projectRoot, current, 'Nothing was changed.'));
    }
    // Already named: an interrupted relink, or nothing left to do.
    const named = 'folder' in current && samePath(current.folder, folder);
    if (!named) {
      if (current.kind === 'file' || current.kind === 'unreachable') {
        throw new Error(`${folderProblemMessage(projectRoot, current)} Nothing was changed.`);
      }
      if (current.kind === 'missing') {
        throw new Error(
          `${projectRoot} is registered with an index in ${current.folder}, which is missing (its drive may not be ` +
            `mounted). Nothing was changed. Mount it, or delete ${indexRecordFile(root)} to drop it.`
        );
      }
      if (isInitialized(projectRoot) || ('database' in current && current.database)) {
        throw new Error(`${projectRoot} already has an index. Nothing was changed.`);
      }
    }
    // With the marker naming this project too, only the old record is left to go.
    for (const owner of named && markerNames(folder, root) ? [] : owners) {
      if (isDirectory(owner.root) && samePath(locateDataDir(owner.root).dir, folder)) {
        throw new Error(`${owner.root} is still there and uses this index. Nothing was changed.`);
      }
    }

    // The marker first. Stopped in between, the old project can no longer remove
    // the folder, and the new one has no record to remove it by; with the record
    // first, the old project's marker would still let it delete what both name.
    writeIndexMarker(folder, root);
    replaceIndexRecord({ root, folder });
    for (const owner of owners) fs.rmSync(owner.file, { force: true });
    return { root, folder };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// indexes
// ---------------------------------------------------------------------------

export type IndexState =
  | 'ok'
  | 'project missing'
  | 'folder missing'
  | 'project and folder missing'
  | 'no database'
  | 'shadowed'
  | 'corrupt record'
  | 'unreadable';

export interface IndexListing {
  /** The record file. */
  record: string;
  root?: string;
  folder?: string;
  /** Bytes in the folder; null when there is none to measure. */
  size: number | null;
  state: IndexState;
  problem?: string;
}

/** Size and state of one record's index. Throws when the root or the folder can't be read. */
function inspectIndex(root: string, folder: string): Pick<IndexListing, 'size' | 'state'> {
  const at = classifyFolder(folder, root);
  if (at.kind === 'unreachable') throw new Error(folderProblemMessage(root, at));
  if (at.kind === 'missing' || at.kind === 'file') {
    return { size: null, state: isDirectory(root) ? 'folder missing' : 'project and folder missing' };
  }
  const size = folderSize(folder);
  if (!isDirectory(root)) return { size, state: 'project missing' };
  const found = locateDataDir(root);
  if (!found.external && fs.existsSync(path.join(found.dir, DB))) return { size, state: 'shadowed' };
  return { size, state: isCodeGraphDatabase(path.join(folder, DB)) ? 'ok' : 'no database' };
}

/** Every external index on record. */
export function listIndexes(): IndexListing[] {
  return listIndexRecords().map((entry): IndexListing => {
    if (!entry.record) return { record: entry.file, size: null, state: 'corrupt record', problem: entry.problem };
    const { root, folder } = entry.record;
    const listing = { record: entry.file, root, folder };
    try {
      return { ...listing, ...inspectIndex(root, folder) };
    } catch (err) {
      return { ...listing, size: null, state: 'unreadable', problem: (err as Error).message };
    }
  });
}

/** The live process a pid file or lock in an index folder names, or null; `self` does not count. */
function liveHolder(folder: string, self?: number): number | null {
  for (const name of ['daemon.pid', 'writer.pid', 'rebuild.pid', 'codegraph.lock']) {
    let content: string;
    try {
      content = readRegularFileSync(path.join(folder, name), 'utf-8', 4096).trim();
    } catch {
      continue;
    }
    let pid: unknown;
    try {
      const value = JSON.parse(content);
      pid = typeof value === 'number' ? value : value?.pid;
    } catch {
      pid = parseInt(content, 10);
    }
    if (typeof pid === 'number' && pid > 0 && pid !== self && isProcessAlive(pid)) return pid;
  }
  return null;
}

/** Does the entry's record file still say what it said when it was listed? */
function recordUnchanged(entry: IndexListing): boolean {
  const now = listIndexRecords().find((e) => e.file === entry.record)?.record;
  return now !== undefined && now.root === entry.root && now.folder === entry.folder;
}

/**
 * Why `--prune` leaves this entry alone, or null. Everything here has to hold
 * before a file in a folder named by a record is deleted.
 */
export function pruneRefusal(entry: IndexListing, self?: number): string | null {
  const { root, folder } = entry;
  const recordOnly = entry.state === 'project and folder missing';
  if ((entry.state !== 'project missing' && !recordOnly) || !root || !folder) return 'its project is not missing';
  // The listing may be as old as an unanswered question.
  if (!recordUnchanged(entry)) return 'its record has changed since it was listed';
  if (isDirectory(root)) return 'its project is there again';
  if (!path.isAbsolute(folder)) return 'the folder is not an absolute path';
  // Only the record goes, so a file or a dangling link in its place is no obstacle.
  if (recordOnly) return isDirectory(folder) ? 'its folder is there again' : null;
  if (isLink(folder)) return 'the folder is a link';
  const real = canonicalProjectRoot(folder);
  const holds = (other: string): boolean => !escapesRoot(path.relative(real, canonicalProjectRoot(other)));
  if (real === path.parse(real).root) return 'the folder is the root of the file system';
  if (holds(os.homedir())) return 'the folder is or holds your home folder';
  const records = usableRecords();
  const project = records.find((r) => holds(r.root));
  if (project) return `the folder is or holds a project, ${project.root}`;
  const marker = path.join(folder, INDEX_MARKER_FILENAME);
  if (!isFile(marker)) {
    return `the folder has no marker file (${INDEX_MARKER_FILENAME}); if it is this project's, ${markerText(folder, root)}`;
  }
  if (!markerNames(folder, root)) {
    return `its marker file does not name that project; if it is this one's, ${markerText(folder, root)}`;
  }
  // No database at all is what an interrupted prune or uninit leaves.
  const db = path.join(folder, DB);
  // One that can't be inspected here is verified again once the folder is claimed.
  if (fs.lstatSync(db, { throwIfNoEntry: false }) &&
      !(isFile(db) && isCodeGraphDatabase(db) &&
        inspectCodeGraphRemovalSchema(db, fs.statSync(db, { bigint: true })) !== 'unverified')) {
    return 'the folder holds no CodeGraph database';
  }
  if (records.filter((r) => samePath(r.folder, folder)).length !== 1) return 'more than one record names the folder';
  const pid = liveHolder(folder, self);
  return pid === null ? null : `a running process (PID ${pid}) is using it`;
}

/**
 * Remove a pruned index: CodeGraph's files, the record while the marker still
 * proves the folder, then the folder if that empties it. A folder already gone
 * leaves only the record. What else stayed is named in `notes`. Returns what
 * stays in the folder.
 */
export function pruneIndex(entry: IndexListing, notes: string[] = []): string[] {
  const release = holdRecords(entry.root ? [entry.root] : []);
  try {
    const refusal = pruneRefusal(entry);
    if (refusal) throw new Error(`Not removing ${entry.folder}: ${refusal}.`);
    const dropRecord = (): void => {
      if (recordUnchanged(entry)) fs.rmSync(entry.record, { force: true });
    };
    if (entry.state !== 'project and folder missing') {
      const releaseIndex = holdForRemoval(entry.folder!);
      let remaining: string[];
      try {
        // A build may have finished between the check and the claim.
        const changed = pruneRefusal(entry, process.pid);
        if (changed) throw new Error(`Not removing ${entry.folder}: ${changed}.`);
        assertVerifiedDatabase(entry.folder!);
        removeDatabase(entry.folder!);
        remaining = removeCodeGraphFiles(entry.folder!, true, dropRecord, false, true);
      } finally {
        releaseIndex();
      }
      dropEmptyFolder(entry.folder!, notes);
      return remaining;
    }
    const at = fs.lstatSync(entry.folder!, { throwIfNoEntry: false });
    if (at) notes.push(`${entry.folder} is a ${at.isSymbolicLink() ? 'link' : 'file'}, not an index folder, and was left as it is.`);
    dropRecord();
    return [];
  } finally {
    release();
  }
}
