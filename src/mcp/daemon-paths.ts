/**
 * Daemon socket + lockfile path helpers — issue #411.
 *
 * One shared `codegraph serve --mcp` daemon per project root means we need a
 * stable, project-keyed rendezvous between cooperating processes. The IPC
 * surface area is just two file paths:
 *
 *   - `daemon.sock` — Unix domain socket / named pipe the daemon listens on.
 *   - `daemon.pid` — atomic-create lockfile holding the daemon's pid + version.
 *
 * Both live under `.codegraph/` so the project-scoped uninstall (`codegraph
 * uninit`) sweeps them up for free.
 *
 * Special-case: Unix domain socket paths have a hard length limit (~104 on
 * macOS, ~108 on Linux); when the in-project path exceeds it we fall back to
 * an absolute-path hash under `os.tmpdir()`. The pidfile always stays in the
 * project (it doesn't have a length limit) — and acts as the authoritative
 * pointer to the socket path the daemon chose.
 *
 * Second special-case (#997, #974): some filesystems can't host an AF_UNIX node
 * AT ALL — ExFAT/FAT external volumes, certain network mounts, WSL2 DrvFs — so
 * `listen()` throws ENOTSUP/EACCES regardless of path length. We can't cheaply
 * tell those apart from a normal volume up front, so instead of guessing we
 * expose an ORDERED candidate list (`getDaemonSocketCandidates`): the in-project
 * path first, the deterministic tmpdir path as the fallback of last resort. The
 * daemon binds the first that works (relocating past a capability error); the
 * proxy connects the first that answers. Both walk the SAME list, so they still
 * converge on whichever the daemon bound with zero coordination.
 *
 * Third special-case (#3417): a folder other users can write to. The prompt
 * hook refuses a socket there, since they could put their own in its place
 * (`isDaemonSocketFolderPrivate`), and `.codegraph/` is such a folder under a
 * umask of 0002, the default where each user has a private group. The daemon
 * skips the in-project candidate then (`getDaemonBindCandidates`) and binds
 * the tmpdir one, which whoever connects finds by walking the same list.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { canonicalProjectRoot, getCodeGraphDir } from '../directory';

/** Soft upper bound for in-project socket paths. */
const POSIX_SOCKET_PATH_LIMIT = 100;

/**
 * Short stable identifier for a project root — used in tmpdir/pipe names.
 *
 * Hashed over {@link canonicalProjectRoot}, never a raw `path.resolve`: the key
 * is a rendezvous, so every spelling of one directory must land on one name or
 * a proxy probes a pipe the running daemon never bound (see that function).
 */
function projectHash(projectRoot: string): string {
  // `crypto` is the slowest builtin to load, and every CLI command loads this file.
  const { createHash } = require('crypto') as typeof import('crypto');
  return createHash('sha256').update(canonicalProjectRoot(projectRoot)).digest('hex').slice(0, 16);
}

/**
 * The deterministic tmpdir socket path for `projectRoot` — the fallback used
 * when the in-project location can't host a socket (too long, or an FS that
 * doesn't support AF_UNIX). Hash keeps it project-scoped, and being purely a
 * function of the root means the daemon and the proxy compute the identical
 * path without talking to each other.
 */
function tmpdirSocketPath(projectRoot: string): string {
  return path.join(os.tmpdir(), `codegraph-${projectHash(projectRoot)}.sock`);
}

/**
 * Ordered socket / named-pipe path candidates the daemon should try to bind (and
 * the proxy should try to connect) for `projectRoot`, most-preferred first.
 * Deterministic given a project root, so independent processes converge without
 * coordination — even when the preferred candidate is unusable and both fall
 * through to the same fallback.
 *
 *   - Windows: a single named pipe (lives in the kernel pipe namespace, not on
 *     the project FS, so neither the length nor the ExFAT hazard applies).
 *   - Short in-project path: `[ .codegraph/daemon.sock , <tmpdir> ]` — try the
 *     project first, fall back to tmpdir if its FS can't host a socket (#997).
 *   - Long in-project path (deep monorepos, Bazel out dirs): `[ <tmpdir> ]` only
 *     — bind would throw ENAMETOOLONG, so we skip straight to tmpdir.
 */
export function getDaemonSocketCandidates(projectRoot: string): string[] {
  if (process.platform === 'win32') {
    return [`\\\\.\\pipe\\codegraph-${projectHash(projectRoot)}`];
  }
  const inProject = path.join(getCodeGraphDir(projectRoot), 'daemon.sock');
  const tmp = tmpdirSocketPath(projectRoot);
  if (inProject.length > POSIX_SOCKET_PATH_LIMIT) return [tmp];
  return [inProject, tmp];
}

/**
 * Whether a socket in `folder` can only be the one its owner put there: the
 * folder is this user's or root's, and no one else can write to it unless a
 * sticky bit keeps each file for its owner to remove, as `/tmp` has. Anyone
 * who can write to a folder without one can move a socket aside and listen in
 * its place, and the folder's owner can remove any file in it. False for a
 * folder that can't be read. A Windows named pipe is in no folder.
 *
 * The prompt hook asks this of the folder of a socket before it connects, and
 * the daemon of the in-project folder before it binds there, so the two agree
 * on where the daemon is ({@link getDaemonBindCandidates}).
 */
export function isDaemonSocketFolderPrivate(folder: string): boolean {
  if (process.platform === 'win32') return true;
  try {
    const uid = process.getuid?.();
    const stat = fs.statSync(folder);
    const othersCanReplace = (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0;
    return (stat.uid === uid || stat.uid === 0) && !othersCanReplace;
  } catch {
    return false;
  }
}

/**
 * The candidates the daemon binds, most-preferred first: those of {@link
 * getDaemonSocketCandidates}, without the in-project path when its folder is
 * there and other users can write to it (#3417). `codegraph init` creates
 * `.codegraph/` with the mode the umask gives it, group-writable under 0002,
 * and the prompt hook refuses a socket in such a folder, so a daemon bound
 * there was one the hook never asked. Skipped like a path too long to bind,
 * the tmpdir candidate is the one bound: `/tmp` has the sticky bit, and the
 * hook and the proxy reach it by walking the full list.
 *
 * Only the daemon's bind reads this. Whoever connects or cleans up walks every
 * candidate, so a daemon bound in the project before the folder's mode changed
 * is still found. A folder that is not there yet has no mode to judge.
 */
export function getDaemonBindCandidates(projectRoot: string): string[] {
  const candidates = getDaemonSocketCandidates(projectRoot);
  if (process.platform === 'win32' || candidates.length < 2) return candidates;
  const folder = path.dirname(candidates[0]!);
  return !fs.existsSync(folder) || isDaemonSocketFolderPrivate(folder) ? candidates : candidates.slice(1);
}

/**
 * The PREFERRED (primary) socket path: the first the daemon tries to bind.
 * Use this only where a single representative path is wanted (the lockfile's
 * informational `socketPath` field, status display). For connecting, walk the
 * full {@link getDaemonSocketCandidates} list — the daemon may bind a fallback
 * when its first candidate is unusable.
 */
export function getDaemonSocketPath(projectRoot: string): string {
  // The candidate list is never empty (≥1 on every platform), so [0] is safe.
  return getDaemonBindCandidates(projectRoot)[0]!;
}

/** Whether `CODEGRAPH_NO_DAEMON` was set to a truthy value. */
export function daemonOptOutSet(): boolean {
  const raw = process.env.CODEGRAPH_NO_DAEMON;
  if (!raw) return false;
  return raw !== '0' && raw.toLowerCase() !== 'false';
}

/** Absolute path to the daemon pid lockfile for `projectRoot`. */
export function getDaemonPidPath(projectRoot: string): string {
  return path.join(getCodeGraphDir(projectRoot), 'daemon.pid');
}

/** Structured contents of the pid lockfile. */
export interface DaemonLockInfo {
  pid: number;
  version: string;
  socketPath: string;
  startedAt: number;
}

/** Whether a lock record contains enough identity data for a socket hello. */
export function canProbeDaemonIdentity(info: DaemonLockInfo): boolean {
  return (
    Number.isInteger(info.pid) &&
    info.pid > 0 &&
    typeof info.socketPath === 'string' &&
    info.socketPath.length > 0
  );
}

/**
 * Verify that the process named by a lockfile is the CodeGraph daemon serving
 * its socket. A bare PID liveness probe is insufficient because OSes reuse PIDs
 * after an OOM/SIGKILL (#1553).
 */
export async function probeDaemonIdentity(info: DaemonLockInfo, timeoutMs = 1_000): Promise<boolean> {
  return await checkDaemonIdentity(info, timeoutMs) === 'verified';
}

type DaemonIdentityCheck = 'verified' | 'stale' | 'unverified' | 'not-socket';

/** A busy listener can time out while its socket and ownership are still valid. */
export function checkDaemonIdentity(info: DaemonLockInfo, timeoutMs = 1_000): Promise<DaemonIdentityCheck> {
  if (!canProbeDaemonIdentity(info)) return Promise.resolve('stale');
  return new Promise<DaemonIdentityCheck>((resolve) => {
    let socket: net.Socket;
    let buffer = '';
    let connected = false;
    let done = false;
    const finish = (result: DaemonIdentityCheck) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish('unverified'), timeoutMs);
    timer.unref?.();
    try {
      socket = net.createConnection(info.socketPath);
    } catch {
      clearTimeout(timer);
      resolve('unverified');
      return;
    }
    socket.once('connect', () => { connected = true; });
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.length > 4096) return finish('unverified');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const hello = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        if (hello.protocol !== 1) return finish('unverified');
        if (hello.pid === info.pid && (info.version === 'unknown' || hello.codegraph === info.version)) {
          return finish('verified');
        }
        // A complete hello can contradict the recorded identity.
        if (typeof hello.pid === 'number' && Number.isInteger(hello.pid) && hello.pid > 0 &&
            typeof hello.codegraph === 'string') return finish('stale');
        finish('unverified');
      } catch {
        finish('unverified');
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!connected && error.code === 'ENOTSOCK') return finish('not-socket');
      const absent = error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
      finish(!connected && absent ? 'stale' : 'unverified');
    });
    socket.on('close', () => finish('unverified'));
  });
}

/**
 * Serialize a {@link DaemonLockInfo} for writing to the pidfile. JSON for
 * human readability — operators occasionally `cat` this when debugging.
 */
export function encodeLockInfo(info: DaemonLockInfo): string {
  return JSON.stringify(info, null, 2) + '\n';
}

/**
 * Parse a pidfile body. Tolerant of old-format pidfiles (plain decimal pid) so
 * a 0.10.x daemon doesn't trip over a 0.9.x lockfile if that ever happens —
 * we treat such a lockfile as "process is unknown version, refuse to share."
 */
export function decodeLockInfo(raw: string): DaemonLockInfo | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed.pid === 'number' &&
      typeof parsed.version === 'string' &&
      typeof parsed.socketPath === 'string' &&
      typeof parsed.startedAt === 'number'
    ) {
      return parsed as DaemonLockInfo;
    }
  } catch {
    // Fall through to legacy plain-pid handling.
  }
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const pid = Number(trimmed);
  if (Number.isSafeInteger(pid)) {
    return { pid, version: 'unknown', socketPath: '', startedAt: 0 };
  }
  return null;
}
