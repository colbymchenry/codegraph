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

import * as fs from 'fs';
import * as path from 'path';
import { getCodeGraphDir } from '../directory';
import { inspectProcessSync, mayBeRebuild, type ProcessEvidence } from './process-identity';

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


/**
 * How long after a record was written its holder's process may seem to have
 * started before it is taken for another process: room for the OS's
 * whole-second answers.
 */
const PID_REUSE_MARGIN_MS = 10_000;

/** How long an answer that did not show a reused PID stands before the OS is asked again. */
const PID_RECHECK_MS = 60_000;

/** What the OS has already said of a PID: the checks below run on every tool call during a rebuild. */
const inspected = new Map<number, ProcessEvidence & { at: number }>();

/**
 * Whether the OS shows that `lock.pid` now belongs to another process (#3839):
 * one that started after the record was written, and that cannot be a rebuild.
 * The start alone is not enough. On Linux it is worked out from the wall clock,
 * so a clock set forward during a rebuild would make the rebuild itself look
 * newer than its record.
 */
function isPidReused(lock: WriterLockInfo): boolean {
  if (lock.startedAt <= 0) return false;
  const reused = (e: ProcessEvidence): boolean =>
    e.startedMs !== null && e.startedMs > lock.startedAt + PID_REUSE_MARGIN_MS && !mayBeRebuild(e.commandLine);
  let seen = inspected.get(lock.pid);
  // What shows a reused PID holds for good: a later owner of the PID started later still.
  if (seen && (reused(seen) || Date.now() - seen.at < PID_RECHECK_MS)) return reused(seen);
  seen = { ...inspectProcessSync(lock.pid), at: Date.now() };
  if (inspected.size >= 64) inspected.clear();
  inspected.set(lock.pid, seen);
  return reused(seen);
}

/**
 * Whether the process a record names is still there to hold the lock: it is
 * running and, for a rebuild's record, is not another process that was given
 * the same PID since. A rebuild has no socket to prove itself with, and a
 * killed one leaves its records behind (#3839). What the OS won't say counts
 * as still held.
 */
export function isLockHolderAlive(lock: WriterLockInfo): boolean {
  return isProcessAlive(lock.pid) && !(lock.mode === 'rebuild' && isPidReused(lock));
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

function encode(info: WriterLockInfo): string {
  return JSON.stringify(info) + '\n';
}

export function decodeWriterLockInfo(raw: string): WriterLockInfo | null {
  try {
    const parsed = JSON.parse(raw.trim()) as Partial<WriterLockInfo>;
    if (typeof parsed.pid !== 'number' || typeof parsed.mode !== 'string') return null;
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

/**
 * Atomically create `writer.pid` (link-into-place, O_EXCL fallback). If held
 * by a dead PID, clear and retry once. Does not steal from a live holder.
 */
export function tryAcquireWriterLock(
  projectRoot: string,
  mode: string,
  lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid',
): WriterAcquireResult {
  const pidPath = getWriterPidPath(projectRoot, lockName);
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });

  const info: WriterLockInfo = {
    pid: process.pid,
    mode,
    startedAt: Date.now(),
    ready: false,
  };

  const attempt = (): WriterAcquireResult => {
    const tmp = `${pidPath}.${process.pid}.tmp`;
    let acquired = false;
    try {
      fs.writeFileSync(tmp, encode(info), { mode: 0o600 });
      try {
        fs.linkSync(tmp, pidPath);
        acquired = true;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          // taken
        } else {
          // No hard links — O_EXCL create.
          try {
            const fd = fs.openSync(pidPath, 'wx', 0o600);
            try {
              fs.writeSync(fd, encode(info));
              acquired = true;
            } finally {
              fs.closeSync(fd);
            }
          } catch (e2: unknown) {
            if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw e2;
          }
        }
      }
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }

    if (acquired) return { kind: 'acquired', pidPath, info };

    let existing: WriterLockInfo | null = null;
    try {
      existing = decodeWriterLockInfo(fs.readFileSync(pidPath, 'utf8'));
    } catch { /* unreadable */ }
    return { kind: 'taken', existing, pidPath };
  };

  let result = attempt();
  if (result.kind === 'taken' && result.existing && result.existing.pid === process.pid &&
      isLockHolderAlive(result.existing)) {
    // Same process already holds it (daemon acquired before engine watch).
    return { kind: 'acquired', pidPath: result.pidPath, info: result.existing };
  }
  if (result.kind === 'taken') {
    const existing = result.existing;
    if (!existing || existing.pid <= 0 || !isLockHolderAlive(existing)) {
      clearStaleWriterLock(projectRoot, lockName);
      result = attempt();
    }
  }
  return result;
}

/**
 * Remove a lock record whose holder is gone, read again just before so that a
 * live holder's is never taken. Returns whether one was removed.
 */
export function clearStaleWriterLock(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): boolean {
  const pidPath = getWriterPidPath(projectRoot, lockName);
  try {
    const cur = decodeWriterLockInfo(fs.readFileSync(pidPath, 'utf8'));
    if (cur && cur.pid > 0 && isLockHolderAlive(cur)) return false;
    fs.unlinkSync(pidPath);
    return true;
  } catch {
    return false;
  }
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
  const tmp = `${pidPath}.${process.pid}.ready.tmp`;
  try {
    const info = readWriterLock(projectRoot);
    if (!info || info.pid !== process.pid) return false;
    fs.writeFileSync(tmp, encode({ ...info, ready: true }), { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, pidPath);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const delay = READY_RETRY_DELAYS_MS[attempt];
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || delay === undefined) {
          return false;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay + Math.floor(Math.random() * 25));
        if (readWriterLock(projectRoot)?.pid !== process.pid) return false;
      }
    }
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed, or never written */ }
  }
}

/** Waits between retries of a writer-record swap refused by Windows (another process has the file open). */
const SWAP_RETRY_DELAYS_MS = [25, 50, 100, 200];

/**
 * Replace the writer record of `fromPid` with `next`, and only that record, so
 * the slot passes between two processes without ever falling free (#2335). A
 * stopped daemon's sessions serve themselves in-process the moment it goes, and
 * one that found the slot free or stale would claim it as their own writer.
 * Compare and rename are separate steps, so callers check the result: whether
 * the record was replaced. Never throws.
 */
export function swapWriterLock(projectRoot: string, fromPid: number, next: WriterLockInfo): boolean {
  const pidPath = getWriterPidPath(projectRoot);
  const tmp = `${pidPath}.${process.pid}.swap.tmp`;
  try {
    if (readWriterLock(projectRoot)?.pid !== fromPid) return false;
    fs.writeFileSync(tmp, encode(next), { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, pidPath);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const delay = SWAP_RETRY_DELAYS_MS[attempt];
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || delay === undefined) {
          return false;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        if (readWriterLock(projectRoot)?.pid !== fromPid) return false;
      }
    }
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed, or never written */ }
  }
}

/** Release if we still own the lock (pid match). */
export function releaseWriterLock(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): void {
  const pidPath = getWriterPidPath(projectRoot, lockName);
  try {
    if (!fs.existsSync(pidPath)) return;
    const info = decodeWriterLockInfo(fs.readFileSync(pidPath, 'utf8'));
    if (info && info.pid === process.pid) {
      fs.unlinkSync(pidPath);
    }
  } catch { /* best-effort */ }
}

/** Read current lock without acquiring. */
export function readWriterLock(projectRoot: string, lockName: 'writer.pid' | 'rebuild.pid' = 'writer.pid'): WriterLockInfo | null {
  const pidPath = getWriterPidPath(projectRoot, lockName);
  try {
    return decodeWriterLockInfo(fs.readFileSync(pidPath, 'utf8'));
  } catch {
    return null;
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

/** Rebuild intent is separate from writer ownership: acquire BEFORE stopping
 * the daemon, so its disconnected proxies cannot reopen SQLite in the gap. */
/**
 * An index rebuild (`codegraph index`) owns the database. Expected and brief,
 * so the MCP layer answers it as guidance, never as a tool error (#1325): an
 * agent that has just run the rebuild often calls a tool right away.
 */
export class RebuildInProgressError extends Error {
  constructor(holder?: string) {
    super(
      "This project's CodeGraph index is being rebuilt (`codegraph index`); the rebuild is in progress, " +
      'so this call was not answered. Ask again in a few seconds: once the rebuild finishes, answers come ' +
      'from the rebuilt index.' + (holder ? ` The rebuild lock is held by ${holder}.` : '')
    );
    this.name = 'RebuildInProgressError';
  }
}

/** Who holds the rebuild lock and in which file, for an error someone has to act on. */
export function rebuildLockHolder(root: string): string {
  const pid = readWriterLock(root, 'rebuild.pid')?.pid;
  return `${pid ? `PID ${pid}` : 'another process'} (${getWriterPidPath(root, 'rebuild.pid')})`;
}

export function assertNoRebuild(root: string): void {
  if (isRebuildInProgress(root)) throw new RebuildInProgressError(rebuildLockHolder(root));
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

/** Whether another live process holds the project's rebuild lock (`codegraph index`). */
export function isRebuildInProgress(root: string): boolean {
  const lock = readWriterLock(root, 'rebuild.pid');
  return !!lock && lock.pid !== process.pid && isLockHolderAlive(lock);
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
  return !!writer && writer.mode === 'rebuild' && writer.pid !== process.pid && isLockHolderAlive(writer);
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
