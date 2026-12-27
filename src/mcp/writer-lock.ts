/**
 * Project writer lock (#1740).
 *
 * At most one long-lived MCP *writer* (shared daemon OR direct-mode /
 * in-process engine that owns the FileWatcher) may serve a given project.
 * The shared daemon already multiplexes N stdio proxies onto one writer; this
 * lock closes the same-OS gap where two direct-mode `serve --mcp` processes
 * (via `CODEGRAPH_NO_DAEMON=1` or proxy→in-process fallback) each start a
 * watcher, contend on `codegraph.lock`, and degrade auto-sync.
 *
 * Deliberately separate from `daemon.pid`: proxies probe the daemon socket
 * and may clear a live pid that has no socket. A direct-mode holder must not
 * look like a daemon. `writer.pid` is only about "who owns live auto-sync".
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readRegularFileSync } from '../file-limits';
import { loadNodeSqlite } from '../db/node-sqlite';
import { findIndexRecord, getCodeGraphDir, holdsDatabase, locateDataDir } from '../directory';
import { FileLock, linkLockFile, releaseOwnedFileSync } from '../utils';

/** Signal-0 liveness (EPERM ⇒ alive). Local copy to avoid a daemon↔writer cycle. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EPERM') return true;
    return false;
  }
}


/** Absolute path to the writer pid lockfile for `projectRoot`. */
export function getWriterPidPath(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): string {
  let root = projectRoot;
  try { root = fs.realpathSync(projectRoot); } catch { /* keep lexical */ }
  return path.join(getCodeGraphDir(root), lockName);
}

/** Structured contents of the writer pidfile. */
export interface WriterLockInfo {
  pid: number;
  /** `direct` | `daemon` | `fallback` — for actionable error text only. */
  mode: string;
  startedAt: number;
  /** False until the MCP owner has finished its initial catch-up. */
  ready?: boolean;
}

export type WriterAcquireResult =
  | { kind: 'acquired'; pidPath: string; info: WriterLockInfo }
  | { kind: 'taken'; existing: WriterLockInfo | null; pidPath: string };

type SlotAcquireResult = WriterAcquireResult
  | { kind: 'reentered'; pidPath: string; info: WriterLockInfo };

function encode(info: WriterLockInfo): string {
  return JSON.stringify(info) + '\n';
}

export function decodeWriterLockInfo(raw: string): WriterLockInfo | null {
  try {
    const parsed = JSON.parse(raw.trim()) as Partial<WriterLockInfo>;
    if (typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0 ||
      parsed.pid > 2_147_483_647 || typeof parsed.mode !== 'string') return null;
    return {
      pid: parsed.pid,
      mode: parsed.mode,
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
      ...(typeof parsed.ready === 'boolean' ? { ready: parsed.ready } : {}),
    };
  } catch {
    return null;
  }
}

/** {@link tryAcquireWriterLockAt} the project's data folder. */
export function tryAcquireWriterLock(
  projectRoot: string,
  mode: string,
  lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid',
): WriterAcquireResult {
  return tryAcquireWriterLockAt(getWriterPidPath(projectRoot, lockName), mode);
}

/**
 * Atomically create the lock at `pidPath` (link-into-place, O_EXCL fallback).
 * If held by a dead PID, clear and retry once. Does not steal from a live
 * holder. A writer slot is refused while the folder is claimed for removal.
 */
export function tryAcquireWriterLockAt(pidPath: string, mode: string): WriterAcquireResult {
  const lockName = path.basename(pidPath);
  const directory = path.dirname(pidPath);
  const rebuildPath = path.join(directory, 'rebuild.pid');
  const databasePath = path.join(directory, 'codegraph.db');
  const database = lockName === 'writer.pid' ? readDatabaseStat(databasePath) : undefined;
  const blockedByRemoval = (requireReadable = false): WriterAcquireResult | undefined => {
    try {
      const removal = readLockAt(rebuildPath, requireReadable);
      if (removal?.mode === 'uninit' && isProcessAlive(removal.pid)) {
        return { kind: 'taken', existing: removal, pidPath };
      }
    } catch {
      return { kind: 'taken', existing: null, pidPath };
    }
    return undefined;
  };
  if (lockName === 'writer.pid') {
    const blocked = blockedByRemoval();
    if (blocked) return blocked;
  }
  fs.mkdirSync(directory, { recursive: true });
  const result = acquireSlot(pidPath, mode, lockName === 'writer.pid');
  // A retry of an existing writer leaves its lease for the remover to see.
  if (result.kind === 'reentered') {
    if (lockName === 'writer.pid' && !cancelReenteredWriterRelease(pidPath, result.info)) {
      return { kind: 'taken', existing: readLockAt(pidPath), pidPath };
    }
    return { ...result, kind: 'acquired' };
  }
  if (lockName === 'writer.pid' && result.kind === 'acquired') {
    const blocked = blockedByRemoval(true);
    if (blocked) {
      releaseWriterSlot(pidPath, result.info);
      return blocked;
    }
    // A remover may have deleted the new writer slot and released its marker
    // already. Confirm ownership only after checking the marker.
    const existing = readLockAt(pidPath);
    if (!matchesLease(existing, result.info)) return { kind: 'taken', existing, pidPath };
    // The remover's cleanup may have missed a writer published after it listed
    // the directory. Confirm that any database we saw before the claim survives.
    if (database !== undefined) {
      const current = database && readDatabaseStat(databasePath);
      if (!database || !current || current.dev !== database.dev || current.ino !== database.ino ||
          current.birthtimeNs !== database.birthtimeNs) {
        releaseWriterSlot(pidPath, result.info);
        return { kind: 'taken', existing: null, pidPath };
      }
    }
  }
  return result;
}

// An absent database is expected on first init. A stat error leaves its state unknown.
function readDatabaseStat(file: string): fs.BigIntStats | null | undefined {
  try {
    return fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  } catch {
    return null;
  }
}

function readLockAt(file: string, requireReadable = false): WriterLockInfo | null {
  try {
    return decodeWriterLockInfo(readRegularFileSync(file, 'utf8', 4096));
  } catch (error) {
    if (requireReadable && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

function matchesLease(current: WriterLockInfo | null, expected: WriterLockInfo): boolean {
  return current?.pid === expected.pid && current.mode === expected.mode && current.startedAt === expected.startedAt;
}

function acquireSlot(pidPath: string, mode: string, writerSlot = false): SlotAcquireResult {
  const info: WriterLockInfo = {
    pid: process.pid,
    mode,
    startedAt: Date.now(),
    ready: false,
  };

  const withSlotGuard = <T>(operation: () => T): T => writerSlot
    ? withWriterGuard(pidPath, operation)
    : new FileLock(`${pidPath}.break`).withLock(operation);
  const taken = (): WriterAcquireResult => ({ kind: 'taken', existing: readLockAt(pidPath), pidPath });
  const attempt = (): WriterAcquireResult => {
    const tmp = `${pidPath}.${process.pid}.tmp`;
    const record = encode(info);
    const acquired = (): WriterAcquireResult => ({ kind: 'acquired', pidPath, info });
    const linked = linkLockFile(pidPath, tmp, record, 0o600);
    if (linked !== undefined) return linked ? acquired() : taken();

    // Keep stale cleanup out between exclusive create and the PID write.
    let entered = false;
    try {
      return withSlotGuard(() => {
        entered = true;
        const fd = fs.openSync(pidPath, 'wx', 0o600);
        try {
          fs.writeSync(fd, record);
          return acquired();
        } finally {
          fs.closeSync(fd);
        }
      });
    } catch (error) {
      if (!entered || (error as NodeJS.ErrnoException).code === 'EEXIST') return taken();
      throw error;
    }
  };

  const result = attempt();
  if (result.kind === 'acquired') return result;
  const { existing } = result;
  if (existing?.pid === process.pid) {
    // Same process already holds it (daemon acquired before engine watch).
    return { kind: 'reentered', pidPath, info: existing };
  }
  if (existing && existing.pid > 0 && isProcessAlive(existing.pid)) return result;

  // Two readers can both see a dead writer. Serialize the recheck and unlink
  // so a late reader cannot delete the winner's live record (#2979).
  try {
    withSlotGuard(() => {
      const raw = readRegularFileSync(pidPath, 'utf8', 4096);
      const current = decodeWriterLockInfo(raw);
      if (current && (current.pid !== existing?.pid || (current.pid > 0 && isProcessAlive(current.pid)))) return;
      fs.unlinkSync(pidPath);
    });
  } catch { /* another contender is clearing it, or it is already gone */ }
  return attempt();
}

/**
 * Waits between retries of the readiness publish refused by Windows, each plus
 * a random 0–24 ms. Whoever waits for `ready` reads writer.pid every 25 ms and
 * has it open for a good part of each period, so a retry a whole number of
 * those periods after a refused one can meet the same read again; the random
 * part puts each retry at an unrelated point of the reader's cycle. Under
 * 300 ms in all: this runs on the server's main thread, and what these leave
 * refused the next `ready()` tries again.
 */
const READY_RETRY_DELAYS_MS = [10, 15, 25, 45, 80];

/**
 * Publish catch-up readiness without exposing a partially-written pidfile.
 * Returns whether the record now says `ready: true`; a record that is not this
 * process's is left alone. Never throws: a publish that did not go through is
 * the caller's to try again. Windows refuses the rename while another process
 * has writer.pid open, even only to read it; there a refusal is retried while
 * the record is still this process's.
 */
export function markWriterReady(projectRoot: string): boolean {
  return markWriterReadyAt(getWriterPidPath(projectRoot));
}

/** {@link markWriterReady} on the file an acquire returned. */
export function markWriterReadyAt(pidPath: string): boolean {
  try {
    const info = readWriterLockAt(pidPath);
    if (!info || info.pid !== process.pid) return false;
    return publishWriterRecord(pidPath, 'ready', { ...info, ready: true },
      () => matchesLease(readLockAt(pidPath), info));
  } catch {
    return false;
  }
}

/** Waits between retries of a writer-record swap refused by Windows (another process has the file open). */
const SWAP_RETRY_DELAYS_MS = [25, 50, 100, 200];

/**
 * Replace the writer record of `fromPid` with `next`, and only that record, so
 * the slot passes between two processes without ever falling free (#2335). A
 * stopped daemon's sessions serve themselves in-process the moment it goes, and
 * one that found the slot free or stale would claim it as their own writer.
 * Returns whether the record was replaced. Never throws.
 */
export function swapWriterLock(projectRoot: string, fromPid: number, next: WriterLockInfo): boolean {
  return swapWriterLockAt(getWriterPidPath(projectRoot), fromPid, next);
}

/** {@link swapWriterLock} on the file an acquire returned, as {@link releaseWriterLockAt} is. */
export function swapWriterLockAt(pidPath: string, fromPid: number, next: WriterLockInfo): boolean {
  try {
    const current = readLockAt(pidPath);
    if (!current || current.pid !== fromPid) return false;
    return publishWriterRecord(pidPath, 'swap', next,
      () => matchesLease(readLockAt(pidPath), current));
  } catch {
    return false;
  }
}

function publishWriterRecord(
  pidPath: string,
  operation: 'ready' | 'swap',
  next: WriterLockInfo,
  ownsWriter: () => boolean,
): boolean {
  const tmp = `${pidPath}.${process.pid}.${operation}.tmp`;
  const retryDelays = operation === 'ready' ? READY_RETRY_DELAYS_MS : SWAP_RETRY_DELAYS_MS;
  let created: fs.BigIntStats | undefined;
  const ownsStaged = (): boolean => {
    const entry = fs.lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
    return !!created && !!entry && entry.dev === created.dev && entry.ino === created.ino &&
      entry.birthtimeNs === created.birthtimeNs;
  };

  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      // Save the identity before writing so a partial write can be cleaned up.
      created = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, encode(next));
    } finally {
      fs.closeSync(fd);
    }

    for (let attempt = 0; ; attempt++) {
      let refusal: string | undefined;
      const published = withWriterGuard(pidPath, () => {
        // Release and stale cleanup use this guard too.
        if (!ownsStaged() || !ownsWriter()) return false;
        try {
          fs.renameSync(tmp, pidPath);
          created = undefined;
          return true;
        } catch (err) {
          refusal = (err as NodeJS.ErrnoException).code;
          return false;
        }
      });
      if (published) return true;
      const delay = retryDelays[attempt];
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(refusal ?? '') || delay === undefined) {
        return false;
      }
      const jitter = operation === 'ready' ? Math.floor(Math.random() * 25) : 0;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay + jitter);
    }
  } finally {
    if (created) releaseOwnedFileSync(tmp, ownsStaged);
  }
}

const IMMEDIATE_RELEASE_RETRY_DELAYS_MS = [2, 4, 8];
// A guard left behind after release can block the next writer's readiness
// and release. Retry guard cleanup for up to twelve seconds, including a
// retry just before the project's one-second readiness tick.
const GUARD_CLEANUP_RETRY_DELAYS_MS = [
  15, 30, 60, 120, 240, 350, 150, 850, ...Array<number>(9).fill(1000),
  1185, // The earlier intervals total 10,815 ms, so the last retry lands at 12 seconds.
];
// A successor can claim via hard link and start releasing before the previous
// writer schedules guard cleanup. Allow release retries after that cleanup's
// last attempt.
const WRITER_RELEASE_RETRY_DELAYS_MS = [...GUARD_CLEANUP_RETRY_DELAYS_MS, 250, 500];
const writerGuardTag = randomUUID();
const activeGuards = new Set<string>();
const pendingGuardCleanups = new Map<string, NodeJS.Timeout>();
const pendingWriterReleases = new Map<string, NodeJS.Timeout>();

function writerPathKey(pidPath: string): string {
  try {
    const directory = fs.statSync(path.dirname(pidPath), { bigint: true });
    // A filesystem can preserve distinct path spellings for the same directory.
    if (directory.ino !== 0n) return `${directory.dev}:${directory.ino}`;
  } catch { /* the directory may already be gone */ }
  return pidPath;
}

class WriterGuardUnavailable extends Error {}

function retryableWriterError(error: unknown): boolean {
  if (error instanceof WriterGuardUnavailable) {
    return error.cause === undefined || retryableWriterError(error.cause);
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'EINTR' || code === 'EAGAIN';
}

function scheduleWriterRetry(
  pending: Map<string, NodeJS.Timeout>, key: string, complete: () => boolean,
  retryDelays: readonly number[], attempt = 0,
): void {
  const delay = retryDelays[attempt];
  if (delay === undefined || pending.has(key)) return;
  const timer = setTimeout(() => {
    pending.delete(key);
    if (!complete()) scheduleWriterRetry(pending, key, complete, retryDelays, attempt + 1);
  }, delay);
  pending.set(key, timer);
  timer.unref();
}

function withWriterGuard<T>(pidPath: string, operation: () => T): T {
  const key = writerPathKey(pidPath);
  const guardPath = `${pidPath}.break`;
  if (activeGuards.has(key)) throw new WriterGuardUnavailable('Writer guard is already held');
  const guard = new FileLock(guardPath, writerGuardTag);
  const clean = () => guard.releaseTaggedGuard();
  const cleanWhenIdle = () => !activeGuards.has(key) && clean();
  activeGuards.add(key);
  try {
    // Recover a transiently refused cleanup by this thread. A different
    // thread or process has a different marker and is left alone.
    if (fs.existsSync(guardPath) && !clean()) {
      scheduleWriterRetry(pendingGuardCleanups, key, cleanWhenIdle, GUARD_CLEANUP_RETRY_DELAYS_MS);
      throw new WriterGuardUnavailable('Writer guard could not be cleared');
    }
    try { guard.acquire(); }
    catch (error) {
      // FileLock's contention error has no errno. Preserve filesystem errors
      // so release can stop retrying a permanent refusal.
      const cause = (error as NodeJS.ErrnoException).code === undefined ? undefined : error;
      throw new WriterGuardUnavailable('Writer guard could not be acquired', { cause });
    }
    // Only a successful acquisition starts a fresh cleanup window. The old
    // guard may have used nearly all its retries under this same key.
    const previousCleanup = pendingGuardCleanups.get(key);
    if (previousCleanup) {
      clearTimeout(previousCleanup);
      pendingGuardCleanups.delete(key);
    }
    try {
      return operation();
    } finally {
      if (!clean()) scheduleWriterRetry(pendingGuardCleanups, key, cleanWhenIdle, GUARD_CLEANUP_RETRY_DELAYS_MS);
    }
  } finally {
    activeGuards.delete(key);
  }
}

function writerEntryKey(entry: fs.BigIntStats): string {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}

function cancelWriterRelease(key: string): void {
  const pending = pendingWriterReleases.get(key);
  if (pending) clearTimeout(pending);
  pendingWriterReleases.delete(key);
}

function statWriterEntry(pidPath: string): fs.BigIntStats | undefined {
  return fs.lstatSync(pidPath, { bigint: true, throwIfNoEntry: false });
}

function isSameWriterEntry(current: fs.BigIntStats | undefined, expected: fs.BigIntStats): boolean {
  return !!current && current.dev === expected.dev && current.ino === expected.ino &&
    current.birthtimeNs === expected.birthtimeNs;
}

function inspectWriterEntry<T>(inspect: () => T): T | undefined {
  for (let attempt = 0; ; attempt++) {
    try {
      return inspect();
    } catch (error) {
      const delay = IMMEDIATE_RELEASE_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !retryableWriterError(error)) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

function captureWriterEntry(pidPath: string): fs.BigIntStats | undefined {
  let transientRefusal = false;
  const entry = inspectWriterEntry(() => {
    transientRefusal = false;
    try { return statWriterEntry(pidPath); }
    catch (error) {
      transientRefusal = retryableWriterError(error);
      throw error;
    }
  });
  if (entry || !transientRefusal) return entry;

  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (!O_NOFOLLOW || !O_NONBLOCK) return undefined;
  try {
    const fd = fs.openSync(pidPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      // Capture the identity without reopening the name. Release will verify
      // it against the pathname under the guard before unlinking.
      const opened = fs.fstatSync(fd, { bigint: true });
      return opened.isFile() ? opened : undefined;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function cancelReenteredWriterRelease(pidPath: string, lease: WriterLockInfo): boolean {
  if (pendingWriterReleases.size === 0) return true;
  return inspectWriterEntry(() => {
    const entry = statWriterEntry(pidPath);
    if (!entry || !matchesLease(readLockAt(pidPath, true), lease) ||
        !isSameWriterEntry(statWriterEntry(pidPath), entry)) return false;
    // The physical writer record identifies the pending release even when
    // the same directory has different path spellings or cannot be statted.
    cancelWriterRelease(writerEntryKey(entry));
    return true;
  }) ?? false;
}

function releaseSlot(pidPath: string, expected?: WriterLockInfo): void {
  releaseOwnedFileSync(pidPath, () => {
    const info = readLockAt(pidPath);
    return info?.pid === process.pid && (!expected || matchesLease(info, expected));
  });
}

function releaseWriterSlot(pidPath: string, expected?: WriterLockInfo): void {
  // Capture a file identity before deferring work. Without an identity there
  // is no safe way to distinguish our record from a later same-PID lease.
  const originalEntry = captureWriterEntry(pidPath);
  if (!originalEntry) return;
  const key = writerEntryKey(originalEntry);
  let original: WriterLockInfo | null | undefined;
  const complete = () => {
    try {
      if (!isSameWriterEntry(statWriterEntry(pidPath), originalEntry)) return true;
      original ??= readLockAt(pidPath, true);
      if (!original || original.pid !== process.pid || (expected && !matchesLease(original, expected))) return true;
      const lease = original;
      withWriterGuard(pidPath, () => {
        if (isSameWriterEntry(statWriterEntry(pidPath), originalEntry) && matchesLease(readLockAt(pidPath, true), lease)) {
          fs.unlinkSync(pidPath);
        }
      });
      return true;
    } catch (error) {
      return !retryableWriterError(error);
    }
  };
  cancelWriterRelease(key);
  for (const delay of IMMEDIATE_RELEASE_RETRY_DELAYS_MS) {
    if (complete()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
  if (!complete()) {
    scheduleWriterRetry(pendingWriterReleases, key, complete, WRITER_RELEASE_RETRY_DELAYS_MS);
  }
}

/** Release if we still own the lock (pid match). */
export function releaseWriterLock(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): void {
  releaseWriterLockAt(getWriterPidPath(projectRoot, lockName));
}

/**
 * {@link releaseWriterLock} for the file an acquire returned: after `codegraph
 * move` the project resolves to another folder than the one that was locked.
 */
export function releaseWriterLockAt(pidPath: string): void {
  if (path.basename(pidPath) === 'writer.pid') releaseWriterSlot(pidPath);
  else releaseSlot(pidPath);
}

/** Reserve the exact index directory for removal, using the same slot as init and index. */
export function holdIndexForRemoval(indexDir: string): () => void {
  const rebuild = acquireSlot(path.join(indexDir, 'rebuild.pid'), 'uninit');
  if (rebuild.kind === 'taken') {
    throw new Error('The CodeGraph index is already in use. Retry after the other command finishes.');
  }
  const release = () => releaseSlot(rebuild.pidPath, rebuild.info);
  try {
    // An opaque writer slot is unsafe to remove. Read it without waiting on a
    // pipe or accepting an unbounded record. Malformed and dead PIDs are stale.
    const writer = path.join(indexDir, 'writer.pid');
    let holder: WriterLockInfo | null;
    try {
      holder = decodeWriterLockInfo(readRegularFileSync(writer, 'utf8', 4096));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      holder = null;
    }
    if (holder && isProcessAlive(holder.pid)) {
      throw new Error(`CodeGraph writer PID ${holder.pid} is still running. Close it and retry.`);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Take a data folder for removal, in {@link holdIndexForRemoval}'s order: its
 * claim, then the write lock. Held by the folder's real path, so that a link to
 * it can be removed meanwhile. Returns what lets go; safe to call twice.
 */
export function holdForRemoval(dataDir: string): () => void {
  const directory = fs.realpathSync(dataDir);
  // A folder that takes no lock file would read as one that is in use.
  fs.accessSync(directory, fs.constants.W_OK);
  const release = holdIndexForRemoval(directory);
  const lock = new FileLock(path.join(directory, 'codegraph.lock'));
  try {
    lock.acquire();
  } catch (err) {
    release();
    throw err;
  }
  return () => {
    lock.release();
    release();
  };
}

/** Read current lock without acquiring. */
export function readWriterLock(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): WriterLockInfo | null {
  return readLockAt(getWriterPidPath(projectRoot, lockName));
}

/** {@link readWriterLock} on the file an acquire returned. */
export function readWriterLockAt(pidPath: string): WriterLockInfo | null {
  return readLockAt(pidPath);
}

const MAX_FRESHNESS_LOCK_BYTES = 4096;

function lockBlocksFreshness(directory: string, name: 'rebuild.pid' | 'writer.pid'): boolean {
  const pidPath = path.join(directory, name);
  const entry = fs.lstatSync(pidPath, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isFile() || entry.size > MAX_FRESHNESS_LOCK_BYTES) return true;

  // The name can be replaced between lstat and open. A FIFO must never park
  // the worker, and the size limit applies to the opened file too.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(pidPath, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino ||
        opened.size > MAX_FRESHNESS_LOCK_BYTES) return true;
    const bytes = Buffer.alloc(opened.size + 1);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (size !== opened.size) return true;
    const lock = decodeWriterLockInfo(bytes.toString('utf8', 0, size));
    if (!lock || !Number.isSafeInteger(lock.pid) || lock.pid <= 0 || lock.pid > 0x7fffffff ||
        !lock.mode.trim() || !Number.isSafeInteger(lock.startedAt) || lock.startedAt <= 0) return true;

    return (name === 'rebuild.pid' || lock.mode === 'rebuild') && isProcessAlive(lock.pid);
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether a live rebuild or an unreadable lock makes freshness counts uncertain. */
export function rebuildBlocksFreshness(root: string): boolean {
  try {
    const directory = path.dirname(getWriterPidPath(root));
    return lockBlocksFreshness(directory, 'rebuild.pid') || lockBlocksFreshness(directory, 'writer.pid') ||
      hiddenIndexBeingBuilt(root);
  } catch {
    return true;
  }
}

/**
 * Actionable message when another live process owns the writer lock (#1740).
 */
export function writerLockHeldMessage(
  existing: WriterLockInfo | null,
  pidPath: string,
): string {
  const who = existing && existing.pid > 0
    ? `PID ${existing.pid} (${existing.mode || 'unknown'} mode)`
    : 'another process';
  return (
    'CodeGraph writer lock held by ' + who + '. ' +
    'Only one live MCP writer may serve a project (auto-sync / index). ' +
    'Stop the other server (if it is the shared daemon, pick it in `codegraph daemon` to stop it; otherwise end the other MCP session), ' +
    'or unset CODEGRAPH_NO_DAEMON so additional clients proxy to the shared daemon. ' +
    'If this is stale, delete ' + pidPath
  );
}

/** Another live process holds the writer slot an engine was to claim. */
export class WriterLockTakenError extends Error {
  constructor(existing: WriterLockInfo | null, pidPath: string) {
    super(writerLockHeldMessage(existing, pidPath));
    this.name = 'WriterLockTakenError';
  }
}

/** Rebuild intent is separate from writer ownership: acquire BEFORE stopping
 * the daemon, so its disconnected proxies cannot reopen SQLite in the gap. */
/**
 * An index rebuild (`codegraph index`, or the first index of `codegraph init`)
 * owns the database. Expected and brief,
 * so the MCP layer answers it as guidance, never as a tool error (#1325): an
 * agent that has just run the rebuild often calls a tool right away.
 */
export class RebuildInProgressError extends Error {
  constructor(message =
    "This project's CodeGraph index is being built right now (`codegraph init` or `codegraph index`), " +
    'so this call was not answered. That takes seconds on a small project and can take minutes on a large ' +
    'one. Ask again a little later: once the index is finished, calls are answered from it.'
  ) {
    super(message);
    this.name = 'RebuildInProgressError';
  }
}

/** A server is closing an index that changed place; answered like a rebuild, but over at once. */
export class IndexMovedError extends RebuildInProgressError {
  constructor() {
    super("This project's CodeGraph index just moved to another folder, so this call was not answered. Ask again now.");
    this.name = 'IndexMovedError';
  }
}

export function assertNoRebuild(root: string): void {
  if (isRebuildInProgress(root) || hiddenIndexBeingBuilt(root)) throw new RebuildInProgressError();
}

/**
 * The live writer `codegraph index` waits for, or null. The rebuild stops a
 * shared daemon and takes its place. A direct-mode server
 * (`CODEGRAPH_NO_DAEMON=1`) or a launcher serving in-process because the daemon
 * was unreachable (`fallback`) is the MCP host's own process, which the rebuild
 * must not stop: that server steps aside on its own once it sees the rebuild's
 * lock (`MCPEngine`), and the rebuild waits for it to let go. So does any
 * server, the shared daemon included, holding the project as one it opened by
 * `projectPath`: its lease holds the lock in `fallback` mode. The holder may
 * be the calling process itself.
 */
export function writerBlockingRebuild(root: string): WriterLockInfo | null {
  const lock = readWriterLock(root);
  if (!lock || lock.pid <= 0) return null;
  // A daemon is stopped by the rebuild; 'rebuild', 'cleanup' and 'handover'
  // are short-lived holders, not a server that stays.
  if (lock.mode !== 'direct' && lock.mode !== 'fallback') return null;
  return lock.pid === process.pid || isProcessAlive(lock.pid) ? lock : null;
}

/** Whether another live process holds the project's rebuild lock (`codegraph index`, or a first `codegraph init`). */
export function isRebuildInProgress(root: string): boolean {
  return isRebuildInProgressAt(getWriterPidPath(root, 'rebuild.pid'));
}

/** {@link isRebuildInProgress} by the path of a `rebuild.pid`. */
export function isRebuildInProgressAt(pidPath: string): boolean {
  const lock = readWriterLockAt(pidPath);
  return !!lock && lock.mode !== 'uninit' && lock.pid !== process.pid && isProcessAlive(lock.pid);
}

/**
 * Whether a rebuild still owns the project: its rebuild lock, or the writer
 * lock it holds while it recreates and indexes the database, names a live
 * process other than this one. A server that stepped aside comes back once
 * this is false; a killed rebuild leaves both files naming a dead process,
 * which counts as finished.
 */
export function isRebuildRunning(root: string): boolean {
  if (isRebuildInProgress(root)) return true;
  const writer = readWriterLock(root);
  if (writer && writer.mode === 'rebuild' && writer.pid !== process.pid && isProcessAlive(writer.pid)) return true;
  return hiddenIndexBeingBuilt(root);
}

/**
 * Another live process, named by the `codegraph.lock` in `dir`, that may be
 * building the index. One that holds the writer slot as a server only syncs, and
 * one that claimed the folder for removal only deletes; an `init` of an older
 * release holds no writer slot.
 */
function builderHoldsIndexLock(dir: string): boolean {
  try {
    const pid = parseInt(readRegularFileSync(path.join(dir, 'codegraph.lock'), 'utf8', 4096), 10);
    if (!(pid > 0 && pid !== process.pid && isProcessAlive(pid))) return false;
    const claim = readWriterLockAt(path.join(dir, 'rebuild.pid'));
    if (claim?.pid === pid && claim.mode === 'uninit') return false;
    const writer = readWriterLockAt(path.join(dir, 'writer.pid'));
    return writer?.pid !== pid || !['daemon', 'direct', 'fallback'].includes(writer.mode);
  } catch {
    return false;
  }
}

/**
 * What the database in `dir` says about its index: `interrupted` while it is
 * being indexed or was left that way, `empty` before anything was, `busy` while
 * a writer keeps readers out.
 */
function databaseState(dir: string): 'finished' | 'interrupted' | 'empty' | 'busy' | 'unreadable' {
  try {
    // node:sqlite alone: the database layer is not loaded at server startup.
    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(path.join(dir, 'codegraph.db'), { readOnly: true });
    try {
      const state = db.prepare("SELECT value FROM project_metadata WHERE key = 'index_state'").get();
      if (state) return state.value === 'indexing' ? 'interrupted' : 'finished';
      return db.prepare('SELECT MAX(indexed_at) AS last FROM files').get()?.last == null ? 'empty' : 'finished';
    } finally {
      db.close();
    }
  } catch (err) {
    // SQLITE_BUSY and SQLITE_LOCKED.
    const code = ((err as { errcode?: number }).errcode ?? 0) & 0xff;
    return code === 5 || code === 6 ? 'busy' : 'unreadable';
  }
}

/**
 * Whether a server with another index of the project open may leave it for the
 * one in `dir`. Not for a database nothing was indexed into yet: an `init` of an
 * older release takes `codegraph.lock` only after it has made the schema.
 */
function indexReady(dir: string): boolean {
  const state = databaseState(dir);
  return state === 'finished' || (state === 'interrupted' && !builderHoldsIndexLock(dir));
}

/**
 * The data folder `root` resolves to now, if that is not `held` and its index is
 * ready to be opened (see {@link indexReady}): one that appeared inside the
 * project, or a move nobody stopped this process for. The server then closes
 * what it holds and opens it anew. Without a database (an unreadable record, a
 * project that is away), or while the new one is being built, this answers null.
 */
export function indexMovedTo(root: string, held: string): string | null {
  const dir = getCodeGraphDir(root);
  return dir !== held && holdsDatabase(dir) && !isRebuildRunning(root) && indexReady(dir) ? dir : null;
}

/**
 * An index inside a project that has an external one on record, being built by
 * an `init` of an older release, which takes only `codegraph.lock`. It hides the
 * external one before it can be opened, so no server opens either. An ordinary
 * sync holds that lock too, on a finished index, and a server's catch-up on an
 * unfinished one; one nobody works on is opened, for the catch-up sync to
 * complete. A database that cannot
 * be read is left for the open to report.
 */
function hiddenIndexBeingBuilt(root: string): boolean {
  if (!findIndexRecord(root)?.record) return false;
  const { dir, external } = locateDataDir(root);
  if (external || !holdsDatabase(dir) || !builderHoldsIndexLock(dir)) return false;
  const state = databaseState(dir);
  return state !== 'finished' && state !== 'unreadable';
}

/**
 * How long `codegraph index` waits for a server holding the project in
 * `direct` or `fallback` mode (a direct-mode or fallback server's own project,
 * or a project any server, the shared daemon included, opened by
 * `projectPath`) to step aside before it fails as it did before servers
 * stepped aside. What the
 * server finishes before it lets go is a tool call or a sync already running
 * (cutting either off would answer the agent with an error or leave the write
 * half done); on a normal project that is well under a second, and a startup
 * catch-up of a large one can take tens of seconds. A holder that has not let
 * go within a minute is an older CodeGraph that never steps aside, or a wedged
 * one, and failing then keeps the agent's shell from waiting out its own
 * command timeout (two minutes in Claude Code). `CODEGRAPH_REBUILD_WAIT_MS`
 * overrides it.
 */
export const REBUILD_HANDOVER_WAIT_MS = 60_000;

/** {@link REBUILD_HANDOVER_WAIT_MS}, or `CODEGRAPH_REBUILD_WAIT_MS` when that is a whole number of milliseconds. */
export function rebuildHandoverWaitMs(): number {
  const raw = process.env.CODEGRAPH_REBUILD_WAIT_MS;
  if (raw === undefined || raw === '') return REBUILD_HANDOVER_WAIT_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : REBUILD_HANDOVER_WAIT_MS;
}

/**
 * Take the writer lock for a rebuild (mode `rebuild`). When a direct-mode or
 * fallback server holds it ({@link writerBlockingRebuild}), wait up to
 * `timeoutMs` for that server to step aside; `onWait` is told once whom it
 * waits for. Any other holder, or one still there at the deadline, is returned
 * as `taken` for the caller to report. The caller must already hold
 * `rebuild.pid`: that is what tells the server to step aside.
 */
export async function acquireWriterLockForRebuild(
  root: string,
  timeoutMs: number,
  onWait?: (holder: WriterLockInfo) => void,
  opts: { pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<WriterAcquireResult> {
  const pollMs = opts.pollMs ?? 100;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const deadline = Date.now() + timeoutMs;
  let told = false;
  for (;;) {
    const result = tryAcquireWriterLock(root, 'rebuild');
    if (result.kind === 'acquired') return result;
    const holder = writerBlockingRebuild(root);
    // Taken, yet no record can be read: released between the two reads, or a
    // file being written or deleted (on Windows a deleted file another handle
    // still has open stays, unreadable, until that handle closes). Try again
    // soon, without spinning on one that stays that way.
    if (!holder && !readWriterLock(root) && Date.now() < deadline) {
      await sleep(Math.max(1, Math.min(UNREADABLE_LOCK_RETRY_MS, deadline - Date.now())));
      continue;
    }
    if (!holder || holder.pid === process.pid || Date.now() >= deadline) return result;
    if (!told) {
      told = true;
      onWait?.(holder);
    }
    await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
  }
}

/** How soon {@link acquireWriterLockForRebuild} tries again when the lock is taken but cannot be read. */
const UNREADABLE_LOCK_RETRY_MS = 5;
