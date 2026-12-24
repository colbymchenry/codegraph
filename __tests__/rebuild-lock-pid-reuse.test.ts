/**
 * A leftover rebuild lock whose PID the OS has since given to another process
 * (#3839): that process started after the lock was written and is no rebuild,
 * so nothing may wait for it. A rebuild that is running keeps its lock,
 * whatever the clock says of when it started.
 *
 * The CLI cases run the built `dist/`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { inspectProcessSync, mayBeRebuild } from '../src/mcp/process-identity';
import {
  clearStaleWriterLock,
  getWriterPidPath,
  isRebuildInProgress,
  isRebuildRunning,
  readWriterLock,
  tryAcquireWriterLock,
} from '../src/mcp/writer-lock';

const DIST = path.resolve(__dirname, '../dist');
const BIN = path.join(DIST, 'bin', 'codegraph.js');
const HOUR = 3_600_000;
const ENV = {
  ...process.env,
  CODEGRAPH_NO_DAEMON: '1',
  // PowerShell can take longer than the default to start on a loaded Windows machine.
  CODEGRAPH_PROCESS_LOOKUP_TIMEOUT_MS: '60000',
};

let root: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg3839-')));
  fs.writeFileSync(path.join(root, 'a.js'), 'function hello() { return 1 }\n');
  CodeGraph.initSync(root).close();
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await gone;
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** A live process that has nothing to do with CodeGraph, or whose command line reads as `args`. */
function unrelated(...args: string[]): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], { stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}

/** A process that takes the rebuild lock itself, as `codegraph index` does. */
async function rebuilding(): Promise<number> {
  const lock = JSON.stringify(path.join(DIST, 'mcp', 'writer-lock.js'));
  const child = spawn(process.execPath, ['-e', [
    `require(${lock}).tryAcquireWriterLock(${JSON.stringify(root)}, 'rebuild', 'rebuild.pid');`,
    "console.log('holding');",
    'setInterval(() => {}, 1000);',
  ].join('\n')], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('exit', (code) => reject(new Error(`the holder exited (${code})`)));
  });
  return child.pid!;
}

function record(pid: number, startedAt: number, mode = 'rebuild', lockName: 'writer.pid' | 'rebuild.pid' = 'rebuild.pid'): void {
  fs.writeFileSync(getWriterPidPath(root, lockName), JSON.stringify({ pid, mode, startedAt }) + '\n');
}

describe('the rebuild lock and a reused PID (#3839)', () => {
  it('reads when a process started and what it runs', () => {
    const before = Date.now();
    const found = inspectProcessSync(unrelated('a-marker'));
    expect(found.commandLine).toContain('a-marker');
    expect(found.startedMs).not.toBeNull();
    // Whole seconds from the OS, so allow a few either side.
    expect(found.startedMs!).toBeGreaterThan(before - 5_000);
    expect(found.startedMs!).toBeLessThan(Date.now() + 5_000);
    expect(inspectProcessSync(2147483646)).toEqual({ startedMs: null, commandLine: null });
  });

  it.each([
    ['node /usr/local/bin/codegraph index', true],
    ['"C:\\Users\\a\\codegraph\\node.exe" --liftoff-only C:\\Users\\a\\codegraph\\lib\\dist\\bin\\codegraph.js status', true],
    [null, true],
    ['node /usr/local/bin/codegraph serve --mcp', false],
    ['C:\\Windows\\System32\\OpenConsole.exe --headless', false],
  ])('%s: may be a rebuild = %s', (commandLine, expected) => {
    expect(mayBeRebuild(commandLine)).toBe(expected);
  });

  // A clock set forward during a rebuild reads this way on Linux: the rebuild
  // seems to have started long after it wrote its lock.
  it('keeps the lock of a rebuild whose start reads later than its record', () => {
    const pid = unrelated('codegraph.js', 'index');
    record(pid, Date.now() - HOUR);
    expect(inspectProcessSync(pid).startedMs!).toBeGreaterThan(Date.now() - HOUR / 2);
    expect(isRebuildInProgress(root)).toBe(true);
    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
    expect(clearStaleWriterLock(root, 'rebuild.pid')).toBe(false);
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(pid);
  });

  it('does not count a CodeGraph MCP server, which never rebuilds', () => {
    record(unrelated('codegraph.js', 'serve', '--mcp'), Date.now() - HOUR);
    expect(isRebuildInProgress(root)).toBe(false);
    expect(clearStaleWriterLock(root, 'rebuild.pid')).toBe(true);
  });

  it('does not count a process that started after the lock was written', () => {
    record(unrelated(), Date.now() - HOUR);
    expect(isRebuildInProgress(root)).toBe(false);
    expect(isRebuildRunning(root)).toBe(false);
    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(process.pid);
  });

  it("clears the writer lock the same killed rebuild left, and no other mode's", () => {
    const pid = unrelated();
    record(pid, Date.now() - HOUR, 'direct', 'writer.pid');
    expect(tryAcquireWriterLock(root, 'rebuild').kind).toBe('taken');
    record(pid, Date.now() - HOUR, 'rebuild', 'writer.pid');
    expect(isRebuildRunning(root)).toBe(false);
    expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
  });

  it('a server replaces the leftover rebuild lock that names the PID it now has', () => {
    const modules = JSON.stringify(path.join(DIST, 'mcp', 'writer-lock.js'));
    const run = spawnSync(process.execPath, ['-e', [
      `const lock = require(${modules});`,
      `const file = lock.getWriterPidPath(${JSON.stringify(root)});`,
      `require('fs').writeFileSync(file, JSON.stringify({ pid: process.pid, mode: 'rebuild', startedAt: ${Date.now() - HOUR} }));`,
      `lock.tryAcquireWriterLock(${JSON.stringify(root)}, 'direct');`,
      `process.stdout.write(require('fs').readFileSync(file, 'utf8'));`,
    ].join('\n'), 'codegraph.js', 'serve', '--mcp'], { env: ENV, encoding: 'utf8', timeout: 120_000 });
    expect(JSON.parse(run.stdout)).toMatchObject({ mode: 'direct' });
  }, 180_000);

  it('keeps honouring a record that does not say when it was written', () => {
    record(unrelated(), 0);
    expect(isRebuildInProgress(root)).toBe(true);
    expect(clearStaleWriterLock(root, 'rebuild.pid')).toBe(false);
  });

  it('keeps the lock of a rebuild that is running', async () => {
    const pid = await rebuilding();
    expect(isRebuildInProgress(root)).toBe(true);
    expect(clearStaleWriterLock(root, 'rebuild.pid')).toBe(false);
    const taken = tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid');
    expect(taken.kind).toBe('taken');
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(pid);
  });
});

/** Run the built CLI to its end. */
function cli(...args: string[]): { status: number | null; output: string } {
  const run = spawnSync(process.execPath, [BIN, ...args], { cwd: root, env: ENV, encoding: 'utf8', timeout: 120_000 });
  return { status: run.status, output: run.stdout + run.stderr };
}

/** Start `serve --mcp` and say whether it answered `initialize` or exited. */
async function serve(): Promise<{ answered: boolean; stderr: string }> {
  const child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, 'serve', '--mcp', '--no-watch', '--path', root], {
    cwd: root, env: ENV, stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  const answered = await new Promise<boolean>((resolve) => {
    let stdout = '';
    child.stdout!.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('"serverInfo"')) resolve(true);
    });
    child.once('close', () => resolve(false));
    child.stdin!.on('error', () => { /* it exited before reading */ });
    child.stdin!.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }) + '\n');
  });
  return { answered, stderr };
}

describe('the CLI with a rebuild lock (#3839)', () => {
  const lockPath = () => getWriterPidPath(root, 'rebuild.pid');

  it('indexes past a leftover lock whose PID was reused', () => {
    record(unrelated(), Date.now() - HOUR);
    const run = cli('index', '--quiet', root);
    expect(run.status, run.output).toBe(0);
    expect(fs.existsSync(lockPath())).toBe(false);
  }, 180_000);

  it('starts the MCP server past a leftover lock whose PID was reused', async () => {
    record(unrelated(), Date.now() - HOUR);
    const server = await serve();
    expect(server.answered, server.stderr).toBe(true);
  }, 120_000);

  it('unlock removes a leftover lock whose PID was reused', () => {
    record(unrelated(), Date.now() - HOUR);
    const run = cli('unlock', root);
    expect(run.output).toContain('Removed stale lock artifacts');
    expect(fs.existsSync(lockPath())).toBe(false);
  }, 180_000);

  it('refuses index and the MCP server while a rebuild runs, naming it, and unlock leaves it', async () => {
    const pid = await rebuilding();
    const held = `PID ${pid} (${lockPath()})`;

    const index = cli('index', '--quiet', root);
    expect(index.status, index.output).toBe(1);
    const shown = cli('index', root);
    expect(shown.output).toContain('Another index rebuild is already in progress');
    expect(shown.output).toContain(held);

    const unlock = cli('unlock', root);
    expect(unlock.output).toContain('Left the rebuild lock');
    expect(unlock.output).toContain(held);

    const server = await serve();
    expect(server.answered).toBe(false);
    expect(server.stderr).toContain(held);
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(pid);
  }, 300_000);
});
