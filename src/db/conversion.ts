/**
 * Converting an index of the last release to the numbered layout (version 18 of
 * the migrations).
 *
 * The conversion rewrites most of the database in one transaction: seconds on a
 * large index, so it runs on a worker thread (the synchronous open, which
 * cannot await one, runs it in line). Either way it holds `codegraph.lock`, is
 * refused while another process writes the index or the disk has too little
 * room, and leaves the index unconverted when it fails or the process is
 * killed.
 *
 * The lock file says, beside its holder's PID, that the holder is converting,
 * and the holder touches it while it lives. A process waits for such a holder
 * while that heartbeat goes on, and for any other one only a short while.
 *
 * A process that stops abandons its conversion at the next step: the
 * transaction rolls back, and the next open converts again.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { createDatabase, type SqliteDatabase } from './sqlite-adapter';
import { CONVERSION_VERSION, getCurrentVersion, runMigrations } from './migrations';
import { IndexBusyError, IndexConversionError, IndexUpgradingError, logWarn } from '../errors';
import { CONVERTING_MARK, FileLock } from '../utils';
import { WORKER_START_SETTLE_MS, workerStarted } from '../worker-teardown';
import { readRegularFileSync } from '../file-limits';
import { addWatchdogProgressPaths } from '../mcp/liveness-watchdog';
import { isRebuildInProgress, readWriterLock, RebuildInProgressError, isAnotherProcessWriting } from '../mcp/writer-lock';

/**
 * Free disk a conversion needs per byte of database. Measured on a 1.49 GB
 * index: its WAL grew to 0.36 of that and SQLite's temporary files to 0.11,
 * while the database file itself grew by less than 0.01.
 */
const ROOM_PER_BYTE = 0.6;
const ROOM_FLOOR_BYTES = 8 * 1024 * 1024;
/** The size the WAL reaches by the end, per byte of database, from the same run. */
const WAL_PER_BYTE = 0.36;
const WAIT_MS = 200;
/** How long the conversion's transaction waits for another writer to finish. */
const WRITE_LOCK_WAIT_MS = 10 * 60_000;
/**
 * How long one attempt at SQLite's write lock waits: a stop is noticed between
 * attempts, and `process.exit` blocks until the worker's current call returns.
 */
const WRITE_LOCK_RETRY_MS = 100;
/** How long a server reports a failed conversion before it tries again. */
const RETRY_AFTER_FAILURE_MS = 60_000;
/**
 * How long a command that converted the index, or waited for its conversion,
 * goes on waiting for the lock: follow-up work, a server's catch-up sync say,
 * takes it next.
 */
const FOLLOW_UP_WAIT_MS = 60_000;
/** How often a converter touches the lock file. */
const HEARTBEAT_MS = 500;

/** How long a wait for another process lasts. Tests lower them. */
export const limits = {
  /**
   * How long a heartbeat stands still before its converter counts as dead or
   * stopped: twenty beats, so that a busy disk or a swapping machine does not fail a
   * waiter, and short enough to report while the user is still watching.
   */
  staleMs: 20 * HEARTBEAT_MS,
  /** For any other holder of the lock, and for a live writer of the index. */
  heldMs: 10_000,
  /** The same for a command that only reads: it can answer without the upgrade. */
  readerMs: 500,
  /** For the lock, after a conversion: see {@link lockAfterConverter}. */
  followUpMs: FOLLOW_UP_WAIT_MS,
};

/** The clock a waiter times a heartbeat by, which no clock step moves. Tests replace it. */
export const clock = {
  now: (): number => performance.now(),
};

/** Bytes an unprivileged process can still write to the file system holding `dir`. Tests replace it. */
export const disk = {
  freeBytes(dir: string): number {
    const stats = fs.statfsSync(dir);
    return stats.bavail * stats.bsize;
  },
};

export interface UpgradeProgress {
  /**
   * `converting` and `compacting`: what this process is doing. `waiting`: for
   * the process that converts. `finishing`: for that process to compact the
   * converted index. `blocked`: for a process that is not converting.
   */
  stage: 'waiting' | 'finishing' | 'blocked' | 'converting' | 'compacting';
  /** The part of the conversion done, estimated from the WAL. */
  percent: number;
  /** Bytes the WAL holds. */
  bytes: number;
}

type ProgressListener = (progress: UpgradeProgress) => void;

const isBusy = (err: unknown): boolean => (((err as { errcode?: number }).errcode ?? 0) & 0xff) === 5;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isUnconverted(db: SqliteDatabase): boolean {
  const version = getCurrentVersion(db);
  return version > 0 && version < CONVERSION_VERSION;
}

/** The version the file at `dbPath` records, read on a connection of its own. */
function versionOf(dbPath: string): number | null {
  const { db } = createDatabase(dbPath, { readOnly: true });
  try {
    db.pragma('busy_timeout = 5000');
    return (db.prepare('SELECT MAX(version) AS version FROM schema_versions').get() as { version: number | null }).version;
  } finally {
    db.close();
  }
}

/**
 * Whether the index at `dbPath` still has to be converted. False for a file
 * that cannot be read, a locked one included: the open that follows reports
 * why. A conversion does not lock readers out (WAL).
 */
export function needsConversion(dbPath: string): boolean {
  try {
    const version = versionOf(dbPath);
    return version !== null && version < CONVERSION_VERSION;
  } catch {
    return false;
  }
}

/** Whether the conversion of `dbPath` is committed: what fails after that did not fail it. */
function isConverted(dbPath: string): boolean {
  try {
    return (versionOf(dbPath) ?? 0) >= CONVERSION_VERSION;
  } catch {
    return false;
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function mtimeOf(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

function inodeOf(file: string): number | null {
  try {
    return fs.statSync(file).ino;
  } catch {
    return null;
  }
}

/** How far along the conversion of `dbPath` is, by the size of its WAL. */
export function conversionPercent(dbPath: string): number {
  const expected = fileSize(dbPath) * WAL_PER_BYTE;
  return expected > 0 ? Math.min(99, Math.floor((fileSize(`${dbPath}-wal`) / expected) * 100)) : 0;
}

function progressOf(dbPath: string, stage: UpgradeProgress['stage']): UpgradeProgress {
  return { stage, percent: conversionPercent(dbPath), bytes: fileSize(`${dbPath}-wal`) };
}

/** A listener is the caller's code, run from timers and worker events: it must not end the process. */
function tell(listener: ProgressListener, progress: UpgradeProgress): void {
  try {
    listener(progress);
  } catch (err) {
    logWarn(`An upgrade progress listener failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const projectRootOf = (dbPath: string): string => path.dirname(path.dirname(dbPath));
const lockPathOf = (dbPath: string): string => path.join(path.dirname(dbPath), 'codegraph.lock');

interface Holder {
  /** Null when the lock file names none that can be read. */
  pid: number | null;
  converting: boolean;
  /** A converter whose heartbeat this process has seen stand still: killed (and its PID reused) or suspended. */
  silent: boolean;
}

/** Who holds the project's lock; null when it is free or its holder is dead. */
function lockHeldBy(dbPath: string): Holder | null {
  let content: string;
  try {
    content = readRegularFileSync(lockPathOf(dbPath), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : { pid: null, converting: false, silent: false };
  }
  const pid = parseInt(content, 10);
  if (!(pid > 0)) return { pid: null, converting: false, silent: false };
  if (!isAlive(pid)) return null;
  const converting = content.includes(CONVERTING_MARK);
  return { pid, converting, silent: converting && isSilent(lockPathOf(dbPath)) };
}

/** What this process has seen of each lock file's heartbeat. */
const heartbeats = new Map<string, { mtime: number; lookedAt: number; still: number }>();

/**
 * Whether the lock file's mtime has stood still for {@link limits.staleMs} of
 * looking. The mtime is only compared with the one seen before, never with the
 * time of day, and one look counts for at most a quarter of the bound, so that
 * neither a first look nor one after a suspend finds a converter silent.
 */
function isSilent(lockPath: string): boolean {
  let mtime: number;
  try {
    mtime = fs.statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  const now = clock.now();
  const seen = heartbeats.get(lockPath);
  if (seen?.mtime !== mtime) {
    heartbeats.set(lockPath, { mtime, lookedAt: now, still: 0 });
    return false;
  }
  seen.still += Math.min(now - seen.lookedAt, limits.staleMs / 4);
  seen.lookedAt = now;
  return seen.still >= limits.staleMs;
}

/** How long `unlock` watches a converter's mark: five beats, which also spans FAT's 2 s timestamp step. */
const UNLOCK_WATCH_MS = 5 * HEARTBEAT_MS;

/**
 * The PID in the converter's lock on `dbPath` when its heartbeat moves while
 * watched; null when the lock is no converter's or stands still, whatever
 * process now has that PID.
 */
export async function beatingConverter(dbPath: string): Promise<number | null> {
  const lockPath = lockPathOf(dbPath);
  const until = performance.now() + UNLOCK_WATCH_MS;
  let first: number | undefined;
  for (;;) {
    let content: string;
    let mtime: number;
    try {
      content = readRegularFileSync(lockPath, 'utf-8');
      mtime = fs.statSync(lockPath).mtimeMs;
    } catch {
      return null;
    }
    if (first === undefined && !content.includes(CONVERTING_MARK)) return null;
    first ??= mtime;
    if (mtime !== first) return parseInt(content, 10) || null;
    if (performance.now() >= until) return null;
    await sleep(WAIT_MS);
  }
}

/**
 * The live process whose lock says it is converting the index at `dbPath`;
 * null when there is none. For a caller that looks once, which cannot tell a
 * stopped heartbeat.
 */
export function activeConverter(dbPath: string): number | null {
  const holder = lockHeldBy(dbPath);
  return holder?.converting ? holder.pid : null;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The other live process that writes this project's index, or null. */
function otherWriter(root: string): number | null {
  const writer = readWriterLock(root);
  return writer && writer.pid > 0 && writer.pid !== process.pid && isAlive(writer.pid) ? writer.pid : null;
}

const notUpgraded = (dbPath: string): string => `The index at ${dbPath} has not been upgraded to the current format`;
const staleHint = (dbPath: string): string => `If this is stale, run 'codegraph unlock' or delete ${lockPathOf(dbPath)}`;

function usedByWriter(dbPath: string, pid: number): IndexBusyError {
  return new IndexBusyError(
    `${notUpgraded(dbPath)}: another CodeGraph process (PID ${pid}) is using it. Stop or update that process to upgrade it.`
  );
}

function lockedBy(dbPath: string, pid: number | null): IndexBusyError {
  const holder = pid === null ? 'another process' : `process ${pid}`;
  return new IndexBusyError(`${notUpgraded(dbPath)}: ${holder} holds its lock. Try again once it is done. ${staleHint(dbPath)}.`);
}

function silentConverter(dbPath: string, pid: number | null): IndexBusyError {
  return new IndexBusyError(
    `An upgrade of the index at ${dbPath} has stopped: process ${pid} holds its lock and has shown no sign of life for over ` +
    `${Math.round(limits.staleMs / 1000)} seconds (it was killed, or is suspended). If it is suspended, resume it; otherwise ` +
    `run 'codegraph unlock' (or delete ${lockPathOf(dbPath)}), then try again.`
  );
}

/** How long one waiter has been waiting for a process that is not converting. */
class Patience {
  private blockedSince: number | null = null;

  constructor(private readonly ms: number = limits.heldMs) {}

  /** Whether to go on waiting for such a process. */
  forBlocker(): boolean {
    this.blockedSince ??= clock.now();
    return clock.now() - this.blockedSince < this.ms;
  }

  /** A converter took over: the clock starts again after it. */
  reset(): void {
    this.blockedSince = null;
  }
}

/**
 * Touch `file` every {@link HEARTBEAT_MS} from a thread of its own, which beats
 * while a synchronous conversion blocks this one. Where its time cannot be set,
 * its own content is written over it instead. Returns what stops it.
 */
function startHeartbeat(file: string): () => void {
  const stop = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const fs = require('fs');
     const { file, stop, every } = require('worker_threads').workerData;
     while (Atomics.wait(stop, 0, 0, every) === 'timed-out') {
       try {
         const now = new Date();
         fs.utimesSync(file, now, now);
       } catch {
         try { fs.writeFileSync(file, fs.readFileSync(file), { flag: 'r+' }); } catch {}
       }
     }`,
    { eval: true, workerData: { file, stop, every: HEARTBEAT_MS } }
  );
  worker.on('error', (err) => logWarn(`The upgrade's heartbeat stopped: ${err instanceof Error ? err.message : String(err)}`));
  worker.unref();
  return () => {
    Atomics.store(stop, 0, 1);
    Atomics.notify(stop, 0);
  };
}

/** Take the project's lock as a converter. Returns what lets it go, or null when another holds it. */
function acquire(dbPath: string): (() => void) | null {
  const lock = new FileLock(lockPathOf(dbPath));
  try {
    lock.acquire();
  } catch (err) {
    // A held lock is refused without a code; a file system error has one.
    if ((err as NodeJS.ErrnoException).code) throw conversionFailure(err, dbPath);
    return null;
  }
  try {
    lock.markConverting();
    const stop = startHeartbeat(lockPathOf(dbPath));
    return () => {
      stop();
      lock.release();
    };
  } catch (err) {
    lock.release();
    throw conversionFailure(err, dbPath);
  }
}

/**
 * One round of a process that wants the index converted: `done` when it is,
 * what releases the lock when this process now holds it to convert, otherwise
 * what it waits for.
 *
 * @throws when the wait has lasted long enough, the converter has stopped, or a
 * rebuild replaces the index.
 */
function takeTurn(dbPath: string, patience: Patience): 'done' | 'waiting' | 'blocked' | (() => void) {
  if (!needsConversion(dbPath)) return 'done';
  const root = projectRootOf(dbPath);
  if (isRebuildInProgress(root)) throw new RebuildInProgressError();
  let holder = lockHeldBy(dbPath);
  if (!holder?.converting) {
    const writer = otherWriter(root);
    if (writer !== null) {
      if (!patience.forBlocker()) throw usedByWriter(dbPath, writer);
      return 'blocked';
    }
    const release = acquire(dbPath);
    if (release) return release;
    holder = lockHeldBy(dbPath);
  }
  if (holder?.converting) {
    if (holder.silent) throw silentConverter(dbPath, holder.pid);
    patience.reset();
    return 'waiting';
  }
  if (!patience.forBlocker()) throw lockedBy(dbPath, holder?.pid ?? null);
  return 'blocked';
}

/**
 * Empty the WAL, which a killed conversion leaves holding up to a third of the
 * database, before the free disk is measured. The conversion's own frames were
 * never committed and are discarded; committed frames a killed writer left are
 * written to the database, as any later checkpoint would.
 */
function foldWal(db: SqliteDatabase): void {
  db.pragma('busy_timeout = 2000');
  db.pragma('wal_checkpoint(TRUNCATE)');
}

/** Throw before anything changes when the disk has no room for the conversion. */
function assertRoom(dbPath: string): void {
  const needed = Math.ceil(fileSize(dbPath) * ROOM_PER_BYTE) + ROOM_FLOOR_BYTES;
  const free = disk.freeBytes(path.dirname(dbPath));
  if (free >= needed) return;
  throw new IndexConversionError(
    `Not enough free disk space to upgrade the index at ${dbPath}: it needs ${needed} bytes and ${free} bytes are free. ` +
    `${NOT_CONVERTED}. Free some space and try again, or rebuild the index with "codegraph index".`
  );
}

const NOT_CONVERTED = 'The index was not converted and still works with the version of CodeGraph that made it';

function conversionFailure(err: unknown, dbPath: string): IndexConversionError {
  if (err instanceof IndexConversionError) return err;
  if (isBusy(err)) {
    return new IndexBusyError(
      `Could not upgrade the index at ${dbPath}: another process is writing to it. ${NOT_CONVERTED}; try again once that process is done.`
    );
  }
  const reason = err instanceof Error ? err.message : String(err);
  return new IndexConversionError(
    `Could not upgrade the index at ${dbPath} to the current format: ${reason}. ` +
    `${NOT_CONVERTED}; to upgrade it, rebuild it with "codegraph index".`
  );
}

const isStopped = (stop?: Int32Array): boolean => !!stop && Atomics.load(stop, 0) !== 0;

function abandoned(dbPath: string): IndexBusyError {
  return new IndexBusyError(
    `The upgrade of the index at ${dbPath} was stopped before it finished, after the database step it was on. ` +
    `${NOT_CONVERTED}; the next run upgrades it.`
  );
}

/**
 * Run the pending migrations on `db`, for a caller that holds the project's
 * lock. Gives up between steps, rolling back, once a rebuild wants the index or
 * `stop` is set.
 */
function migrate(db: SqliteDatabase, dbPath: string, onStep?: (step: string) => void, stop?: Int32Array): void {
  const check = (): void => {
    if (isStopped(stop)) throw abandoned(dbPath);
    if (isRebuildInProgress(projectRootOf(dbPath))) throw new RebuildInProgressError();
  };
  db.pragma(`busy_timeout = ${WRITE_LOCK_RETRY_MS}`);
  const deadline = performance.now() + WRITE_LOCK_WAIT_MS;
  try {
    for (;;) {
      check();
      try {
        return runMigrations(db, getCurrentVersion(db), (step) => {
          check();
          onStep?.(step);
        });
      } catch (err) {
        // Another writer: the transaction is rolled back, so the whole of it is tried again.
        if (!isBusy(err) || performance.now() >= deadline) throw err;
      }
    }
  } finally {
    db.pragma('busy_timeout = 5000');
  }
}

/** The conversion on a connection of its own: the worker's work. */
export function convertDatabase(dbPath: string, onStep?: (step: string) => void, stop?: Int32Array): void {
  const { db } = createDatabase(dbPath);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('cache_size = -64000');
    migrate(db, dbPath, onStep, stop);
    // Give the WAL's room back before compacting needs it.
    foldWal(db);
  } finally {
    db.close();
  }
}

/**
 * Convert the index open on `db`, in line, for a synchronous open. Blocks while
 * another process converts it. `onStep` is called inside the transaction.
 */
export function convertIndexSync(dbPath: string, db: SqliteDatabase, onStep?: (step: string) => void): void {
  const opened = inodeOf(dbPath);
  const patience = new Patience();
  let ownBeat: number | undefined;
  let release: () => void;
  for (;;) {
    // The strict read: a failed one is an error, not a converted index.
    if (!isUnconverted(db)) return;
    if (inodeOf(dbPath) !== opened) {
      throw new IndexBusyError(`The index at ${dbPath} was replaced while it waited to be upgraded; try again.`);
    }
    // Held by this process's PID, whose conversion cannot end while this thread
    // waits. Only a mark that does not beat is watched to the bound: a dead
    // converter's, whose PID this process was given again (a container's).
    const holder = lockHeldBy(dbPath);
    if (holder?.pid === process.pid) {
      if (holder.silent) throw silentConverter(dbPath, holder.pid);
      const beat = mtimeOf(lockPathOf(dbPath));
      ownBeat ??= beat;
      if (!holder.converting || beat !== ownBeat) throw new IndexUpgradingError(dbPath, conversionPercent(dbPath));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS);
      continue;
    }
    const turn = takeTurn(dbPath, patience);
    if (typeof turn === 'function') {
      release = turn;
      break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS);
  }
  try {
    if (!isUnconverted(db)) return;
    foldWal(db);
    assertRoom(dbPath);
    migrate(db, dbPath, onStep);
  } catch (err) {
    if (!isConverted(dbPath)) throw unconvertedBecause(err, dbPath);
  } finally {
    release();
  }
}

/** What to throw for a conversion that ended with `err` before its commit. */
function unconvertedBecause(err: unknown, dbPath: string, stop?: Int32Array): Error {
  if (isRebuildInProgress(projectRootOf(dbPath))) return new RebuildInProgressError();
  return isStopped(stop) ? abandoned(dbPath) : conversionFailure(err, dbPath);
}

async function convertOffThread(dbPath: string, onStep: (step: string) => void, stop: Int32Array): Promise<void> {
  const script = path.join(__dirname, 'conversion-worker.js');
  // Run from source, where no compiled worker exists.
  if (!fs.existsSync(script)) return convertDatabase(dbPath, onStep, stop);
  const { Worker: WorkerCtor } = await import('node:worker_threads');
  // Told to stop meanwhile: a process that is exiting must get no new worker.
  if (isStopped(stop)) throw abandoned(dbPath);
  await new Promise<void>((resolve, reject) => {
    // Never terminated: it ends by itself once it has answered, and a server that
    // stops does not exit while it is still starting (worker-teardown.ts).
    const worker: Worker = new WorkerCtor(script, { workerData: { dbPath, stop } });
    const started = workerStarted(worker);
    starting.add(started);
    void started.then(() => starting.delete(started));
    worker.on('message', (message: { ready?: true; step?: string; failed?: { message: string; errcode: number } | null }) => {
      if (message.ready) return;
      if (message.step !== undefined) onStep(message.step);
      else if (message.failed) reject(Object.assign(new Error(message.failed.message), { errcode: message.failed.errcode }));
      else resolve();
    });
    worker.once('error', reject);
    // No effect once an answer has settled the promise.
    worker.once('exit', (code) => reject(new Error(`the conversion worker stopped early (exit ${code})`)));
  });
}

/** Conversion workers that have not sent their first message yet. */
const starting = new Set<Promise<void>>();

/** Settles once no conversion worker is still starting, or after the cap for a wedged start. */
export async function conversionWorkersStarted(): Promise<void> {
  if (starting.size === 0) return;
  let cap: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(starting),
    new Promise<void>((resolve) => { cap = setTimeout(resolve, WORKER_START_SETTLE_MS); }),
  ]);
  clearTimeout(cap);
}

/** Give the converted file's free pages back. Skipping it, for any reason, is not a failed conversion. */
async function compact(dbPath: string): Promise<void> {
  try {
    const root = projectRootOf(dbPath);
    if (isRebuildInProgress(root) || isAnotherProcessWriting(root)) return;
    const { DatabaseConnection } = await import('./index');
    const conn = DatabaseConnection.open(dbPath);
    try {
      await conn.compactIfSparse();
    } finally {
      conn.close();
    }
  } catch (err) {
    logWarn(`The upgraded index at ${dbPath} was not compacted: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Convert and compact, holding the lock. */
async function convertHeld(dbPath: string, report: (stage: UpgradeProgress['stage']) => void, stop: Int32Array): Promise<void> {
  if (!needsConversion(dbPath)) return;
  const unwatch = addWatchdogProgressPaths([dbPath, `${dbPath}-wal`]);
  try {
    let ticker: NodeJS.Timeout | undefined;
    try {
      const { db } = createDatabase(dbPath);
      try {
        foldWal(db);
      } finally {
        db.close();
      }
      assertRoom(dbPath);
      report('converting');
      ticker = setInterval(() => report('converting'), 500);
      await convertOffThread(dbPath, () => report('converting'), stop);
    } catch (err) {
      if (!isConverted(dbPath)) throw unconvertedBecause(err, dbPath, stop);
      logWarn(`After upgrading the index at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearInterval(ticker);
    }
    if (isStopped(stop)) return;
    report('compacting');
    await compact(dbPath);
  } finally {
    unwatch();
  }
}

/** An {@link upgradeIndex} run of this process. */
interface Upgrade {
  listeners: Set<ProgressListener>;
  /** Set to 1 to give it up, read by the conversion's worker too. */
  stop: Int32Array;
  converting: boolean;
}

async function runUpgrade(dbPath: string, upgrade: Upgrade, report: (stage: UpgradeProgress['stage']) => void, heldMs?: number): Promise<void> {
  const patience = new Patience(heldMs);
  let release: () => void;
  for (;;) {
    if (isStopped(upgrade.stop)) throw abandoned(dbPath);
    // Once the index is converted a reader needs no lock, whatever its holder does next.
    const turn = takeTurn(dbPath, patience);
    if (turn === 'done') return;
    if (typeof turn === 'function') {
      release = turn;
      break;
    }
    report(turn);
    await sleep(WAIT_MS);
  }
  upgrade.converting = true;
  try {
    await convertHeld(dbPath, report, upgrade.stop);
  } finally {
    release();
  }
}

const upgrades = new Map<string, Upgrade & { done: Promise<void> }>();
const failures = new Map<string, { error: IndexConversionError; at: number; inode: number | null }>();

/** The failure of a conversion of this file a short while ago, which a server reports instead of trying again. */
function recentFailure(dbPath: string): IndexConversionError | null {
  const failed = failures.get(dbPath);
  if (!failed) return null;
  if (Date.now() - failed.at < RETRY_AFTER_FAILURE_MS && inodeOf(dbPath) === failed.inode) return failed.error;
  failures.delete(dbPath);
  return null;
}

/**
 * Convert the index at `dbPath` off this thread and compact it, or wait for the
 * process that is doing so. Resolves at once when there is nothing to convert.
 * Callers in one process share one run. `heldMs` bounds the wait for a process
 * that is not converting. `signal` gives up a run this call starts, at its next
 * step.
 *
 * @throws {IndexConversionError} the index was not converted.
 * @throws {RebuildInProgressError} `codegraph index` is rebuilding it.
 */
export function upgradeIndex(dbPath: string, onProgress?: ProgressListener, heldMs?: number, signal?: AbortSignal): Promise<void> {
  let upgrade = upgrades.get(dbPath);
  if (!upgrade) {
    const state: Upgrade = { listeners: new Set(), stop: new Int32Array(new SharedArrayBuffer(4)), converting: false };
    const abandon = (): void => { Atomics.store(state.stop, 0, 1); };
    if (signal?.aborted) abandon();
    else signal?.addEventListener('abort', abandon, { once: true });
    const report = (stage: UpgradeProgress['stage']): void => {
      if (state.listeners.size === 0) return;
      const progress = progressOf(dbPath, stage);
      for (const listener of state.listeners) tell(listener, progress);
    };
    // A turn later, so the caller's listener is registered before the first report.
    const done = Promise.resolve()
      .then(() => runUpgrade(dbPath, state, report, heldMs))
      .then(
        () => { failures.delete(dbPath); },
        (error: unknown) => {
          // A busy index is checked again at once: that costs next to nothing.
          if (error instanceof IndexConversionError && !(error instanceof IndexBusyError)) {
            failures.set(dbPath, { error, at: Date.now(), inode: inodeOf(dbPath) });
          }
          throw error;
        }
      )
      .finally(() => {
        upgrades.delete(dbPath);
        signal?.removeEventListener('abort', abandon);
      });
    upgrade = Object.assign(state, { done });
    upgrades.set(dbPath, upgrade);
  }
  if (onProgress) upgrade.listeners.add(onProgress);
  return upgrade.done;
}

/** {@link upgradeIndex} for a caller that asks again and again: a fresh failure is thrown, not retried. */
export async function upgradeUnlessFailed(dbPath: string, onProgress?: ProgressListener, signal?: AbortSignal): Promise<void> {
  const failed = recentFailure(dbPath);
  if (failed) throw failed;
  await upgradeIndex(dbPath, onProgress, undefined, signal);
}

/**
 * Before writing: wait while a converter still holds the lock, which it keeps
 * to compact after the index is converted. `signal`, a server that stops, ends
 * the wait, as does a rebuild of the project by another process: the caller
 * then meets the held lock.
 *
 * Returns whether it found another process converting.
 *
 * @throws {IndexBusyError} the converter has shown no sign of life.
 */
export async function waitForConverter(dbPath: string, onProgress?: ProgressListener, signal?: AbortSignal): Promise<boolean> {
  // A rebuild of this process's own is not seen, so `recreate()` still waits.
  const givenUp = (): boolean => !!signal?.aborted || isRebuildInProgress(projectRootOf(dbPath));
  // This process's own run, which may not hold the lock yet; it reports to its listeners.
  while (upgrades.has(dbPath) && !givenUp()) await sleep(WAIT_MS);
  for (let found = false; ; found = true) {
    const holder = lockHeldBy(dbPath);
    if (givenUp() || !holder?.converting) return found;
    if (holder.silent) throw silentConverter(dbPath, holder.pid);
    if (onProgress) tell(onProgress, progressOf(dbPath, needsConversion(dbPath) ? 'waiting' : 'finishing'));
    await sleep(WAIT_MS);
  }
}

/** Whether a command has a conversion's follow-up work to outwait. */
export interface ConversionFollowUp {
  due: boolean;
}

/**
 * Take `lock`, the project's, to write: after {@link waitForConverter}, one
 * attempt. A command that passes `followUp` and has converted the index or
 * waited for a converter, here or before, tries again while another process
 * holds the lock, for up to {@link limits.followUpMs}; `signal` and `stop` end
 * that, as does a rebuild. Taking the lock settles `followUp`. A dead holder's
 * lock is taken over as always.
 *
 * @throws as {@link FileLock.acquire} and {@link waitForConverter} do.
 */
export async function lockAfterConverter(
  lock: FileLock,
  dbPath: string,
  options: { followUp?: ConversionFollowUp; onProgress?: ProgressListener; signal?: AbortSignal; stop?: AbortSignal }
): Promise<void> {
  const { followUp, onProgress, signal, stop } = options;
  const ended = signal && stop ? AbortSignal.any([signal, stop]) : signal ?? stop;
  const patience = new Patience(limits.followUpMs);
  let refusal: unknown;
  for (;;) {
    if (await waitForConverter(dbPath, onProgress, ended)) {
      if (followUp) followUp.due = true;
      patience.reset();
    }
    if (refusal && ended?.aborted) throw refusal;
    try {
      lock.acquire();
      if (followUp) followUp.due = false;
      return;
    } catch (err) {
      // A held lock is refused without a code; a file system error has one.
      const giveUp = !followUp?.due || !!(err as NodeJS.ErrnoException).code || ended?.aborted ||
        isRebuildInProgress(projectRootOf(dbPath)) || !patience.forBlocker();
      if (giveUp) throw err;
      refusal = err;
    }
    if (onProgress) tell(onProgress, progressOf(dbPath, 'blocked'));
    await sleep(WAIT_MS);
  }
}

/** Whether this process is converting an index, which a server does not idle out of. */
export function isUpgrading(): boolean {
  return [...upgrades.values()].some((upgrade) => upgrade.converting);
}

const background = new Map<string, Promise<void>>();

/**
 * Start the conversion without waiting for it, once however often it is asked.
 * Never rejects: {@link assertUpgraded} reports a failure.
 */
export function upgradeInBackground(dbPath: string, signal?: AbortSignal): Promise<void> {
  let run = background.get(dbPath);
  if (!run) {
    run = upgradeIndex(dbPath, undefined, undefined, signal)
      .catch((error) => {
        process.stderr.write(`[CodeGraph] ${error instanceof Error ? error.message : String(error)}\n`);
      })
      .finally(() => background.delete(dbPath));
    background.set(dbPath, run);
  }
  return run;
}

/**
 * For a server, which must answer rather than wait: return when the index needs
 * no conversion, otherwise start one and say it is under way. A `readOnly`
 * server starts none, nor does one that stops (`signal`, which also gives up a
 * conversion it started).
 *
 * @throws {IndexUpgradingError} while the index is being converted.
 * @throws {IndexBusyError} when this server must not or cannot convert it now.
 * @throws {IndexConversionError} when the last attempt failed a short while ago.
 * @throws {RebuildInProgressError} while `codegraph index` rebuilds it.
 */
export function assertUpgraded(dbPath: string, options: { readOnly?: boolean; signal?: AbortSignal } = {}): void {
  if (!needsConversion(dbPath)) {
    failures.delete(dbPath);
    return;
  }
  const root = projectRootOf(dbPath);
  if (isRebuildInProgress(root)) throw new RebuildInProgressError();
  const failed = recentFailure(dbPath);
  if (failed) throw failed;
  const holder = lockHeldBy(dbPath);
  if (holder?.silent) throw silentConverter(dbPath, holder.pid);
  if (!holder?.converting) {
    const writer = otherWriter(root);
    if (writer !== null) throw usedByWriter(dbPath, writer);
    if (options.readOnly) {
      throw new IndexBusyError(`${notUpgraded(dbPath)}, and this server only reads it. Run "codegraph status" once to upgrade it.`);
    }
    if (holder && holder.pid !== process.pid) throw lockedBy(dbPath, holder.pid);
  }
  if (!options.readOnly && !options.signal?.aborted) void upgradeInBackground(dbPath, options.signal);
  throw new IndexUpgradingError(dbPath, conversionPercent(dbPath));
}

/**
 * {@link assertUpgraded} for a server that answers from an index it cannot
 * convert: why it cannot now, for it to open the index as it is
 * ({@link readOldLayout}), or null once there is nothing to convert.
 *
 * @throws {IndexUpgradingError} while the index is being converted.
 * @throws {RebuildInProgressError} while `codegraph index` rebuilds it.
 */
export function notUpgradedBecause(dbPath: string, options: { readOnly?: boolean; signal?: AbortSignal } = {}): string | null {
  try {
    assertUpgraded(dbPath, options);
    return null;
  } catch (err) {
    if (err instanceof IndexConversionError) return err.message;
    throw err;
  }
}

/**
 * {@link notUpgradedBecause} for a handle that already reads the index as it
 * is: an attempt under way, this server's or another's, leaves it answering,
 * with the reason `why` it was opened for, until that has committed.
 */
export function stillNotUpgradedBecause(
  dbPath: string,
  why: string,
  options: { readOnly?: boolean; signal?: AbortSignal } = {}
): string | null {
  try {
    return notUpgradedBecause(dbPath, options);
  } catch (err) {
    if (err instanceof IndexUpgradingError) return why;
    throw err;
  }
}

/**
 * Let a read-only connection read an index of an earlier release as it is, by
 * temporary views that give it the tables and node numbers the queries name.
 * A column or table that release did not have yet reads as empty. For an index
 * `codegraph index` is rebuilding, or one that could not be converted, also
 * while a later attempt converts it.
 */
export function readOldLayout(db: SqliteDatabase): void {
  const columnsOf = (table: string): string[] =>
    (db.prepare('SELECT name FROM pragma_table_info(?, \'main\')').all(table) as Array<{ name: string }>).map((c) => c.name);

  const referenceColumns = columnsOf('unresolved_refs');
  // A reference's name and path are numbered by the reference itself, so that
  // looking either up is a key lookup: a DISTINCT view is built in full first.
  const references = referenceColumns.map((name) => {
    if (name === 'from_node_id') return 'n.rowid AS from_node';
    if (name === 'reference_name') return 'r.id AS name_id';
    if (name === 'file_path') return 'r.id AS file_id';
    return `r.${name} AS ${name}`;
  });
  if (!referenceColumns.includes('status')) references.push("'pending' AS status", "'' AS name_tail");

  // LEFT, though every edge and reference has its nodes: SQLite then drops a
  // join no column is read from, so counting does not look up every end.
  db.exec(`
    CREATE TEMP VIEW nodes AS SELECT *, rowid AS num, rowid AS rowid FROM main.nodes;
    CREATE TEMP VIEW edge_rows AS
      SELECT e.id AS id, s.rowid AS source, t.rowid AS target, e.kind AS kind, e.metadata AS metadata,
             e.line AS line, e.col AS col, e.provenance AS provenance
      FROM main.edges e LEFT JOIN main.nodes s ON s.id = e.source LEFT JOIN main.nodes t ON t.id = e.target;
    CREATE TEMP VIEW unresolved_ref_rows AS
      SELECT ${references.join(', ')} FROM main.unresolved_refs r LEFT JOIN main.nodes n ON n.id = r.from_node_id;
    CREATE TEMP VIEW ref_names AS SELECT id, reference_name FROM main.unresolved_refs;
    CREATE TEMP VIEW ref_paths AS SELECT id, file_path AS path FROM main.unresolved_refs;
  `);
  if (!columnsOf('files').includes('generated')) {
    db.exec('CREATE TEMP VIEW files AS SELECT *, 0 AS generated FROM main.files');
  }
  if (columnsOf('name_segment_vocab').length === 0) {
    db.exec('CREATE TEMP TABLE name_segment_vocab (segment TEXT, name TEXT)');
  }
  if (columnsOf('object_members').length === 0) {
    db.exec('CREATE TEMP TABLE object_members (id INTEGER PRIMARY KEY, owner TEXT, lines TEXT, names TEXT)');
  }
}
