/**
 * The daemon binds its socket where the prompt hook will accept it (#3417).
 *
 * The hook refuses a socket in a folder other users can write to, unless a
 * sticky bit keeps each file for its owner: someone who can write there could
 * move the socket aside and listen in its place. `codegraph init` creates
 * `.codegraph/` with the mode the umask gives it, and under a umask of 0002,
 * the default wherever each user has a group of their own (Ubuntu), that is
 * `drwxrwxr-x`. The daemon bound its socket in that folder all the same, so
 * the hook never asked it: every prompt ran a cold explore of its own, and
 * nothing said why.
 *
 * The check stays. The daemon now asks it of the project's folder before it
 * binds, and binds the temp-directory socket when the folder fails it, the
 * way it already does for a path too long to bind. Whoever connects walks
 * both paths, so they find it there.
 *
 * Every folder here gets its mode from `chmod`, so the tests say the same
 * under any umask.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'node:child_process';
import CodeGraph from '../src/index';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import {
  decodeLockInfo,
  getDaemonBindCandidates,
  getDaemonPidPath,
  getDaemonSocketCandidates,
  getDaemonSocketPath,
  isDaemonSocketFolderPrivate,
} from '../src/mcp/daemon-paths';
import { exploreViaDaemon, type DaemonExplore } from '../src/mcp/hook-client';

const POSIX = process.platform !== 'win32';
const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* best-effort */ }
  }
});

/** A project folder, with a `.codegraph/` of `mode` when one is given. */
function project(mode?: number): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-shared-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  if (mode !== undefined) {
    fs.mkdirSync(path.join(root, '.codegraph'));
    fs.chmodSync(path.join(root, '.codegraph'), mode);
  }
  return root;
}

const PRIVATE: Array<[string, number]> = [['755', 0o755], ['700', 0o700]];
const SHARED: Array<[string, number]> = [
  ['775, what a umask of 0002 gives a new folder', 0o775],
  ['757', 0o757],
  ['777', 0o777],
];

describe.runIf(POSIX)('where the daemon binds, by who can write to .codegraph/ (#3417)', () => {
  it.each(PRIVATE)('binds in the project when only this user can write to the folder (mode %s)', (_mode, mode) => {
    const root = project(mode);
    const inProject = path.join(root, '.codegraph', 'daemon.sock');

    expect(isDaemonSocketFolderPrivate(path.dirname(inProject))).toBe(true);
    expect(getDaemonBindCandidates(root)).toEqual(getDaemonSocketCandidates(root));
    expect(getDaemonBindCandidates(root)[0]).toBe(inProject);
    expect(getDaemonSocketPath(root)).toBe(inProject);
  });

  it.each(SHARED)('binds in the temp directory when other users can write to the folder (mode %s)', (_mode, mode) => {
    const root = project(mode);
    const [inProject, inTemp] = getDaemonSocketCandidates(root);

    expect(inProject).toBe(path.join(root, '.codegraph', 'daemon.sock'));
    expect(isDaemonSocketFolderPrivate(path.dirname(inProject!))).toBe(false);
    expect(getDaemonBindCandidates(root)).toEqual([inTemp]);
    expect(getDaemonSocketPath(root)).toBe(inTemp);
  });

  // Whoever connects, or cleans up after a daemon, reads both paths whatever
  // the folder's mode is now: a daemon bound before it changed is still found.
  it.each([...PRIVATE, ...SHARED])('still names both paths to whoever connects (mode %s)', (_mode, mode) => {
    const root = project(mode);

    expect(getDaemonSocketCandidates(root)).toHaveLength(2);
    expect(getDaemonSocketCandidates(root)[0]).toBe(path.join(root, '.codegraph', 'daemon.sock'));
  });

  it('binds in the project when the shared folder has the sticky bit, like /tmp', () => {
    const root = project(0o1777);

    expect(getDaemonBindCandidates(root)).toEqual(getDaemonSocketCandidates(root));
  });

  it('binds in the temp directory when another user owns the folder', () => {
    const root = project(0o755);
    const mine = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(mine + 1);

    expect(getDaemonBindCandidates(root)).toEqual(getDaemonSocketCandidates(root).slice(1));
  });

  it('does not judge a folder that is not there yet', () => {
    const root = project();

    expect(getDaemonBindCandidates(root)).toEqual(getDaemonSocketCandidates(root));
  });
});

describe.runIf(!POSIX)('where the daemon binds on Windows (#3417)', () => {
  it('is the one named pipe, which is in no folder', () => {
    const root = project();

    expect(getDaemonBindCandidates(root)).toEqual(getDaemonSocketCandidates(root));
    expect(getDaemonBindCandidates(root)).toHaveLength(1);
    expect(isDaemonSocketFolderPrivate(path.join(root, '.codegraph'))).toBe(true);
  });
});

/** An indexed project whose `.codegraph/` has `mode`, whatever the umask made it. */
async function indexedProject(mode: number): Promise<string> {
  const root = project();
  fs.writeFileSync(
    path.join(root, 'orders.ts'),
    'export function placeOrder() { return chargeCard(); }\nexport function chargeCard() { return 1; }\n',
  );
  const cg = await CodeGraph.init(root, { index: true });
  cg.close();
  fs.chmodSync(path.join(root, '.codegraph'), mode);
  return root;
}

/**
 * The real daemon for `root`, from the built CLI, started the way a launcher
 * starts it but as a child of this test, which stops it. Resolves with the
 * socket it says it listens on.
 */
async function startDaemon(root: string): Promise<{ socketPath: string; stderr: () => string }> {
  let stderr = '';
  const child: ChildProcess = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, 'serve', '--mcp', '--path', root], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, CODEGRAPH_DAEMON_INTERNAL: '1', CODEGRAPH_NO_DAEMON: '' },
  });
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  cleanups.push(async () => {
    child.kill('SIGTERM');
    const forced = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(forced);
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    const listening = /Listening on (\S+) \(pid/.exec(stderr);
    if (listening) return { socketPath: listening[1]!, stderr: () => stderr };
    if (child.exitCode !== null) throw new Error(`the daemon exited before it listened:\n${stderr}`);
    if (Date.now() > deadline) throw new Error(`the daemon did not listen within 30s:\n${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Ask the daemon as the prompt hook does, until it answers: one still opening its index says it is busy. */
async function askAsTheHook(root: string): Promise<DaemonExplore> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const answer = await exploreViaDaemon(root, 'how does placeOrder work', 15_000);
    if (answer.status !== 'unavailable' || Date.now() > deadline) return answer;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.runIf(POSIX)('the prompt hook reaches the daemon of a project whose folder others can write to (#3417)', () => {
  it('reaches it on the temp-directory socket when .codegraph/ is group-writable', async () => {
    const root = await indexedProject(0o775);
    const [inProject, inTemp] = getDaemonSocketCandidates(root);
    // What a daemon from before this fix, killed outright, leaves behind.
    fs.writeFileSync(inProject!, '');

    const daemon = await startDaemon(root);
    const answer = await askAsTheHook(root);

    expect(answer.status).toBe('answered');
    expect(answer.status === 'answered' && answer.text).toContain('placeOrder');
    expect(daemon.socketPath).toBe(inTemp);
    expect(daemon.stderr()).toContain(`Other users can write to ${path.dirname(inProject!)}`);
    expect(fs.existsSync(inProject!)).toBe(false);
    expect(decodeLockInfo(fs.readFileSync(getDaemonPidPath(root), 'utf8'))?.socketPath).toBe(inTemp);
  }, 90_000);

  it('still reaches it in the project when only this user can write to .codegraph/', async () => {
    const root = await indexedProject(0o755);
    const [inProject] = getDaemonSocketCandidates(root);

    const daemon = await startDaemon(root);

    expect(daemon.socketPath).toBe(inProject);
    expect(daemon.stderr()).not.toContain('Other users can write to');
    const answer = await askAsTheHook(root);
    expect(answer.status).toBe('answered');
    expect(answer.status === 'answered' && answer.text).toContain('placeOrder');
  }, 90_000);
});
