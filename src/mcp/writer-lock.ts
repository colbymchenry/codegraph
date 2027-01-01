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
import { getCodeGraphDir } from '../directory';
import { UninitRetryError } from '../errors';
import { FileLock, linkLockFile, releaseOwnedFileSync } from '../utils';
import { processBirthDomain, readProcessBirth } from './process-birth';

type WriterOwner = 'current' | 'occupied' | 'stale';

/** Signal-0 liveness, with a birth check only for comparable records. */
function writerOwner(lock: WriterLockInfo): WriterOwner {
  try {
    process.kill(lock.pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'stale' : 'occupied';
  }
  if (lock.processBirth !== undefined) {
    const domain = processBirthDomain(lock.processBirth);
    if (!domain) return 'occupied';
    const observed = readProcessBirth(lock.pid);
    // Another boot or namespace, or an unavailable check, leaves ownership
    // uncertain.
    if (processBirthDomain(observed) !== domain) return 'occupied';
    if (observed !== lock.processBirth) return 'stale';
  }
  return lock.pid === process.pid ? 'current' : 'occupied';
}

/** Whether the current record's owner is confirmed gone. */
export function isWriterLockStale(lock: WriterLockInfo): boolean {
  return writerOwner(lock) === 'stale';
}

/** Whether this process owns the lock, including any recorded birth identity. */
export function isOwnWriterLock(lock: WriterLockInfo | null): lock is WriterLockInfo {
  return lock !== null && lock.pid === process.pid && writerOwner(lock) === 'current';
}

function withOwnBirth(lock: WriterLockInfo): WriterLockInfo {
  if (lock.pid !== process.pid || lock.processBirth !== undefined) return lock;
  const processBirth = readProcessBirth(process.pid);
  return processBirth === undefined ? lock : { ...lock, processBirth };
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
  /** Optional OS identity. Null means a record supplied a malformed value. */
  processBirth?: string | null;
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
      ...('processBirth' in parsed
        ? { processBirth: typeof parsed.processBirth === 'string' ? parsed.processBirth : null }
        : {}),
      ...(typeof parsed.ready === 'boolean' ? { ready: parsed.ready } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Atomically create `writer.pid` (link-into-place, O_EXCL fallback). If held
 * by a dead owner, clear and retry once. Does not steal from a live holder.
 */
export function tryAcquireWriterLock(
  projectRoot: string,
  mode: string,
  lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid',
): WriterAcquireResult {
  return claimWriterLock(projectRoot, mode, lockName);
}

// Only direct startup and rebuilds can wait. Keep the synchronous claim and
// its callers independent of the retry window.
interface StaleWriterRetry {
  record?: { entry: fs.BigIntStats; raw: string };
  database?: fs.BigIntStats | null;
  busy: boolean;
}

function claimWriterLock(
  projectRoot: string,
  mode: string,
  lockName: 'writer.pid' | 'rebuild.pid',
  retry?: StaleWriterRetry,
): WriterAcquireResult {
  const pidPath = getWriterPidPath(projectRoot, lockName);
  const directory = path.dirname(pidPath);
  const rebuildPath = path.join(directory, 'rebuild.pid');
  const databasePath = path.join(directory, 'codegraph.db');
  const database = lockName === 'writer.pid' ? readDatabaseStat(databasePath) : undefined;
  // An uninit can finish during a sharing delay, even leaving the directory
  // in place. The retry still belongs to the database we first saw.
  if (retry?.record && retry.database !== undefined &&
      (!retry.database || !database || !isSameWriterEntry(database, retry.database))) {
    return { kind: 'taken', existing: null, pidPath };
  }
  if (retry) retry.database = database;
  const blockedByRemoval = (requireReadable = false): WriterAcquireResult | undefined => {
    try {
      const removal = readLockAt(rebuildPath, requireReadable);
      if (removal?.mode === 'uninit' && writerOwner(removal) !== 'stale') {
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
  // A removal may have completed while the stale cleanup was asleep.
  if (!retry?.record) fs.mkdirSync(directory, { recursive: true });
  const result = acquireSlot(pidPath, mode, lockName === 'writer.pid', retry);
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
  return current?.pid === expected.pid && current.mode === expected.mode && current.startedAt === expected.startedAt &&
    current.processBirth === expected.processBirth;
}

const REBUILD_MARKER_RETRY_DELAYS_MS = [5, 10, 20, 40, 80];

interface RebuildIndexIdentity {
  directory: fs.BigIntStats;
  database: fs.BigIntStats | undefined;
}

function readRebuildIndexIdentity(pidPath: string): RebuildIndexIdentity | undefined {
  const directoryPath = path.dirname(pidPath);
  try {
    const directory = fs.statSync(directoryPath, { bigint: true });
    const database = readDatabaseStat(path.join(directoryPath, 'codegraph.db'));
    if (!directory.isDirectory() || directory.ino === 0n || database === null ||
        (database && (!database.isFile() || database.ino === 0n))) return undefined;
    // A missing database is meaningful only while the directory still exists.
    if (!isSameWriterEntry(fs.statSync(directoryPath, { bigint: true }), directory)) return undefined;
    return { directory, database };
  } catch {
    return undefined;
  }
}

function matchesRebuildIndex(current: RebuildIndexIdentity | undefined, expected: RebuildIndexIdentity): boolean {
  return !!current && isSameWriterEntry(current.directory, expected.directory) &&
    (expected.database ? isSameWriterEntry(current.database, expected.database) : current.database === undefined);
}

function acquireSlot(pidPath: string, mode: string, writerSlot = false, retry?: StaleWriterRetry): SlotAcquireResult {
  const withSlotGuard = <T>(operation: () => T): T => {
    if (writerSlot) return withWriterGuard(pidPath, operation);
    const guardPath = `${pidPath}.break`;
    if (mode !== 'rebuild') return new FileLock(guardPath).withLock(operation);

    // A stranded guard blocks the next rebuild attempt. Retry cleanup only
    // for this acquisition, even if another guard has the same PID.
    const guard = new FileLock(guardPath, randomUUID());
    guard.acquire();
    try {
      return operation();
    } finally {
      guard.releaseTaggedGuard();
    }
  };
  const taken = (): WriterAcquireResult => ({ kind: 'taken', existing: readLockAt(pidPath), pidPath });
  const attempt = (rebuildIndex?: RebuildIndexIdentity, createRetry = 0): WriterAcquireResult => {
    const info = withOwnBirth({ pid: process.pid, mode, startedAt: Date.now(), ready: false });
    const record = encode(info);
    const acquired = (): WriterAcquireResult => ({ kind: 'acquired', pidPath, info });
    if (!rebuildIndex) {
      const linked = linkLockFile(pidPath, `${pidPath}.${process.pid}.tmp`, record, 0o600);
      if (linked !== undefined) return linked ? acquired() : taken();
    }

    // Keep stale cleanup out between exclusive create and the PID write.
    let entered = false;
    let opened = false;
    let published: fs.BigIntStats | undefined;
    let result: WriterAcquireResult;
    try {
      result = withSlotGuard(() => {
        if (rebuildIndex && !matchesRebuildIndex(readRebuildIndexIdentity(pidPath), rebuildIndex)) return taken();
        entered = true;
        const fd = fs.openSync(pidPath, 'wx', 0o600);
        opened = true;
        try {
          fs.writeSync(fd, record);
          // Capture the exact marker for cleanup if the index changes before handoff.
          if (rebuildIndex) published = fs.fstatSync(fd, { bigint: true });
          return acquired();
        } finally {
          fs.closeSync(fd);
        }
      });
    } catch (error) {
      // After a delayed unlink, Windows can still refuse the replacement create.
      // Wait outside the guard and recheck the same index. Once open succeeds,
      // even a partial write belongs to this attempt and must not be retried.
      const delay = REBUILD_MARKER_RETRY_DELAYS_MS[createRetry];
      if (rebuildIndex && entered && !opened && delay !== undefined && retryableWriterError(error)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        return attempt(rebuildIndex, createRetry + 1);
      }
      if (rebuildIndex || !entered || (error as NodeJS.ErrnoException).code === 'EEXIST') return taken();
      throw error;
    }
    if (rebuildIndex && result.kind === 'acquired') {
      const ownsMarker = () => {
        try {
          return !!published?.ino && isSameWriterEntry(statWriterEntry(pidPath), published) &&
            matchesLease(readLockAt(pidPath, true), info) && isSameWriterEntry(statWriterEntry(pidPath), published);
        } catch {
          return false;
        }
      };
      if (!matchesRebuildIndex(readRebuildIndexIdentity(pidPath), rebuildIndex) || !ownsMarker()) {
        releaseOwnedFileSync(pidPath, ownsMarker);
        return taken();
      }
    }
    return result;
  };

  let result: WriterAcquireResult;
  let attempted = false;
  try {
    // Existing legacy or opaque locks do not need an identity lookup. Only
    // look up our birth when there is a slot we can try to publish into.
    const raw = readRegularFileSync(pidPath, 'utf8', 4096);
    result = { kind: 'taken', existing: decodeWriterLockInfo(raw), pidPath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { kind: 'taken', existing: null, pidPath };
    attempted = true;
    result = attempt();
  }
  if (result.kind === 'acquired') return result;
  const { existing } = result;
  const owner = existing ? writerOwner(existing) : 'stale';
  // A retry may find a new lease published by this same process.
  if (retry?.record && (!existing || owner === 'current')) return result;
  if (existing && owner === 'current') {
    // A daemon handover can finish while we verify our own process.
    // The synchronous claim still competes for the slot. A waiting caller
    // can reread it without loading a birth provider for a legacy lease.
    if (writerSlot) {
      const claim = retry || attempted ? taken() : attempt();
      if (claim.kind === 'acquired' || !claim.existing || !matchesLease(claim.existing, existing)) return claim;
      return { kind: 'reentered', pidPath, info: claim.existing };
    }
    return { kind: 'reentered', pidPath, info: existing };
  }
  if (owner === 'occupied') return result;

  // Two readers can both see a stale writer. Serialize the recheck and unlink
  // so a late reader cannot delete the winner's live record (#2979).
  const retryRebuild = !writerSlot && mode === 'rebuild' && existing?.mode === 'rebuild';
  let rebuildRetry: { entry: fs.BigIntStats; raw: string; index: RebuildIndexIdentity } | undefined;
  for (let attemptNumber = 0; ; attemptNumber++) {
    const delay = retryRebuild ? REBUILD_MARKER_RETRY_DELAYS_MS[attemptNumber] : undefined;
    try {
      const outcome = withSlotGuard(() => {
        const index = retryRebuild ? readRebuildIndexIdentity(pidPath) : undefined;
        if ((retryRebuild && !index) || (rebuildRetry && !matchesRebuildIndex(index, rebuildRetry.index))) return 'taken';
        const entry = existing ? statWriterEntry(pidPath) : undefined;
        // Preserve every byte for a rebuild retry, including invalid UTF-8.
        const raw = readRegularFileSync(pidPath, retryRebuild ? 'latin1' : 'utf8', 4096);
        const current = decodeWriterLockInfo(retryRebuild ? Buffer.from(raw, 'latin1').toString('utf8') : raw);
        if (current && (!existing || !matchesLease(current, existing) || writerOwner(current) !== 'stale')) return 'taken';
        if (!current && existing) return 'taken';
        if (existing) {
          // Checking a process can take time. A replacement file belongs to
          // a new lease, even on the first attempt or with identical contents.
          const previous = rebuildRetry ?? retry?.record;
          if (!entry?.isFile() || !isSameWriterEntry(statWriterEntry(pidPath), entry) ||
              (previous && (previous.raw !== raw || !isSameWriterEntry(entry, previous.entry)))) return 'taken';
        }
        try {
          fs.unlinkSync(pidPath);
        } catch (error) {
          if (entry && index && delay !== undefined && retryableWriterError(error)) {
            rebuildRetry ??= { entry, raw, index };
            return 'retry';
          }
          if (retry && entry && (error as NodeJS.ErrnoException).code === 'EBUSY') {
            retry.record = { entry, raw };
            retry.busy = true;
            return 'taken';
          }
          throw error;
        }
        return 'cleared';
      });
      if (outcome === 'cleared') break;
      if (outcome === 'taken' || delay === undefined) return taken();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      return taken();
    }
    // Windows can briefly refuse deletion. Wait outside the guard so the
    // other process can close the file, then recheck ownership under guard.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
  // A vanished marker can be the gap before another contender publishes. A
  // delayed claim may use that gap only if the same index is still there.
  return attempt(rebuildRetry?.index);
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
  const pidPath = getWriterPidPath(projectRoot);
  try {
    const info = readWriterLock(projectRoot);
    if (!isOwnWriterLock(info)) return false;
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
  const pidPath = getWriterPidPath(projectRoot);
  try {
    const current = readLockAt(pidPath);
    if (!current || current.pid !== fromPid) return false;
    if (fromPid === process.pid && !isOwnWriterLock(current)) return false;
    return publishWriterRecord(pidPath, 'swap', withOwnBirth(next),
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
    return isOwnWriterLock(info) && (!expected || matchesLease(info, expected));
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
      if (!isOwnWriterLock(original) || (expected && !matchesLease(original, expected))) return true;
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

/** Release if this process still owns the lock. */
export function releaseWriterLock(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): void {
  const pidPath = getWriterPidPath(projectRoot, lockName);
  if (lockName === 'writer.pid') releaseWriterSlot(pidPath);
  else releaseSlot(pidPath);
}

/** Reserve the exact index directory for removal, using the same slot as init and index. */
export function holdIndexForRemoval(indexDir: string): () => void {
  const rebuild = acquireSlot(path.join(indexDir, 'rebuild.pid'), 'uninit');
  if (rebuild.kind === 'taken') {
    throw new UninitRetryError('The CodeGraph index is already in use. Retry after the other command finishes.');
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
    if (holder && writerOwner(holder) !== 'stale') {
      throw new UninitRetryError(`CodeGraph writer PID ${holder.pid} is still running. Close it and retry.`);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** Read current lock without acquiring. */
export function readWriterLock(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): WriterLockInfo | null {
  return readLockAt(getWriterPidPath(projectRoot, lockName));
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

    return (name === 'rebuild.pid' || lock.mode === 'rebuild') && writerOwner(lock) !== 'stale';
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether a live rebuild or an unreadable lock makes freshness counts uncertain. */
export function rebuildBlocksFreshness(root: string): boolean {
  try {
    const directory = path.dirname(getWriterPidPath(root));
    return lockBlocksFreshness(directory, 'rebuild.pid') || lockBlocksFreshness(directory, 'writer.pid');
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
  constructor() {
    super(
      "This project's CodeGraph index is being built right now (`codegraph init` or `codegraph index`), " +
      'so this call was not answered. That takes seconds on a small project and can take minutes on a large ' +
      'one. Ask again a little later: once the index is finished, calls are answered from it.'
    );
    this.name = 'RebuildInProgressError';
  }
}

export function assertNoRebuild(root: string): void {
  if (isRebuildInProgress(root)) throw new RebuildInProgressError();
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
  return writerOwner(lock) === 'stale' ? null : lock;
}

/** A single default project's rebuild marker, held only by its serving engine. */
export interface DeadRebuildMarker {
  file: string;
  entry: fs.BigIntStats;
  raw: Buffer;
}

function unchangedMarkerEntry(current: fs.BigIntStats | undefined, entry: fs.BigIntStats): boolean {
  return !!current?.isFile() && isSameWriterEntry(current, entry) && current.size === entry.size &&
    current.mtimeNs === entry.mtimeNs && current.ctimeNs === entry.ctimeNs && current.nlink === 1n;
}

function readRebuildMarker(file: string): DeadRebuildMarker | undefined {
  const entry = statWriterEntry(file);
  if (!entry?.isFile() || !entry.ino || !entry.birthtimeNs || entry.nlink !== 1n ||
      entry.size > MAX_FRESHNESS_LOCK_BYTES) return undefined;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, flags);
  try {
    if (!unchangedMarkerEntry(fs.fstatSync(fd, { bigint: true }), entry)) return undefined;
    const size = Number(entry.size);
    const bytes = Buffer.alloc(size + 1);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== size ||
        !unchangedMarkerEntry(statWriterEntry(file), entry)) return undefined;
    return { file, entry, raw: bytes.subarray(0, size) };
  } finally {
    fs.closeSync(fd);
  }
}

function sameRebuildMarker(current: DeadRebuildMarker | undefined, previous: DeadRebuildMarker): boolean {
  return current?.file === previous.file && unchangedMarkerEntry(current.entry, previous.entry) &&
    current.raw.equals(previous.raw);
}

/**
 * A killed index leaves rebuild.pid. Once a serving engine has seen ESRCH on
 * that exact PID-only marker, reuse of the PID cannot start another rebuild.
 * Never use this observation to claim a lock, delete a marker or open a project.
 */
export function checkRebuildWhileServing(root: string, previous?: DeadRebuildMarker): {
  active: boolean; dead?: DeadRebuildMarker;
} {
  try {
    const marker = readRebuildMarker(getWriterPidPath(root, 'rebuild.pid'));
    if (marker) {
      if (previous && sameRebuildMarker(marker, previous)) return { active: false, dead: previous };
      const lock = decodeWriterLockInfo(marker.raw.toString('utf8'));
      if (lock?.mode === 'rebuild' && lock.processBirth === undefined && lock.pid !== process.pid &&
          Number.isSafeInteger(lock.startedAt) && lock.startedAt > 0) {
        // With no birth identity, only ESRCH establishes staleness.
        if (writerOwner(lock) !== 'stale') return { active: true };
        if (sameRebuildMarker(readRebuildMarker(marker.file), marker)) return { active: false, dead: marker };
      }
    }
  } catch { /* No stable observation. Check the current holder normally. */ }
  return { active: isRebuildInProgress(root) };
}

/** Whether another live process holds the project's rebuild lock (`codegraph index`, or a first `codegraph init`). */
export function isRebuildInProgress(root: string): boolean {
  const lock = readWriterLock(root, 'rebuild.pid');
  return !!lock && lock.mode !== 'uninit' && writerOwner(lock) === 'occupied';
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
  return !!writer && writer.mode === 'rebuild' && writerOwner(writer) === 'occupied';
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
  return acquireWriterWithWait(root, 'rebuild', timeoutMs, onWait, opts);
}

/** A direct server refuses a live holder immediately. */
export function acquireWriterLockForDirect(root: string): Promise<WriterAcquireResult> {
  return acquireWriterWithWait(root, 'direct', Infinity);
}

// A Windows reader can still deny deletion after the writer has exited.
// Allow brief sharing delays without spending the entire rebuild timeout.
const STALE_WRITER_RETRY_MS = [15, 30, 60, 120, 240, 300];

async function acquireWriterWithWait(
  root: string,
  mode: 'direct' | 'rebuild',
  timeoutMs: number,
  onWait?: (holder: WriterLockInfo) => void,
  opts: { pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<WriterAcquireResult> {
  const pollMs = opts.pollMs ?? 100;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const deadline = Date.now() + timeoutMs;
  let told = false;
  const retry: StaleWriterRetry = { busy: false };
  let attempt = 0;
  for (;;) {
    retry.busy = false;
    const result = claimWriterLock(root, mode, 'writer.pid', retry);
    if (result.kind === 'acquired') return result;
    if (retry.busy) {
      const delay = STALE_WRITER_RETRY_MS[attempt++];
      const remaining = deadline - Date.now();
      if (delay === undefined || remaining <= 0) return result;
      await sleep(Math.min(delay, remaining));
      if (mode === 'direct' && isRebuildRunning(root)) return result;
      continue;
    }
    // A changed or unreadable record ends this takeover. Never treat it
    // as a fresh stale lock on a later rebuild poll.
    if (retry.record || mode === 'direct') return result;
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
