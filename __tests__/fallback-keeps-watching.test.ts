/**
 * A session that serves in-process because no shared daemon can start keeps
 * its project's index up to date by itself. It retries the daemon with
 * backoff, and hands its engine and the writer slot back first (#2277); when
 * the retry finds no daemon either, the engine has to come back without
 * waiting for the next tool call, or nothing watches the project meanwhile.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { getDaemonPidPath } from '../src/mcp/daemon-paths';
import { getWriterPidPath, readWriterLock } from '../src/mcp/writer-lock';

const PROXY = path.resolve(__dirname, '../dist/mcp/proxy.js');
const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const REFUSE_DAEMON_SPAWNS = path.resolve(__dirname, 'fixtures/refuse-detached-spawns.cjs');
const LOSE_THE_CLAIM = path.resolve(__dirname, 'fixtures/claim-writer-slot-first.cjs');
const PROCESS_BIRTH = path.resolve(__dirname, '../dist/mcp/process-birth.js');

const line = (msg: object): string => JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n';

interface ToolReply {
  result?: { content: Array<{ text: string }> };
  error?: { message: string };
}

async function until(check: () => boolean, what: () => string, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what()}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const children: ChildProcess[] = [];
const dirs: string[] = [];

/** One MCP session: a process, what it printed, and a way to ask it. */
class Session {
  out = '';
  err = '';
  private lastId = 1;
  readonly child: ChildProcess;

  constructor(args: string[], env: Record<string, string>) {
    this.child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_PROMPT_HOOK: '1',
        CODEGRAPH_NO_WATCHDOG: '1', CODEGRAPH_PPID_POLL_MS: '0', CODEGRAPH_STARTUP_HANDSHAKE_TIMEOUT_MS: '0',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(this.child);
    this.child.stdout!.on('data', (d) => { this.out += d; });
    this.child.stderr!.on('data', (d) => { this.err += d; });
    this.child.stdin!.on('error', () => { /* gone */ });
    this.child.stdin!.write(line({
      id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    }));
  }

  /** Call a tool; resolves the answer's text. */
  async ask(name = 'codegraph_status', args: object = {}): Promise<string> {
    const answer = await this.request(name, args);
    expect(answer.result, JSON.stringify(answer)).toBeDefined();
    return answer.result!.content[0]!.text;
  }

  async request(name: string, args: object = {}): Promise<ToolReply> {
    const id = ++this.lastId;
    this.child.stdin!.write(line({ id, method: 'tools/call', params: { name, arguments: args } }));
    let answer: ToolReply | undefined;
    await until(() => {
      for (const l of this.out.split('\n')) {
        try { const m = JSON.parse(l); if (m.id === id) answer = m; } catch { /* a marker, or half a line */ }
      }
      return answer !== undefined;
    }, () => `answer ${id}\n${this.err}`, 30_000);
    return answer!;
  }

  async sees(marker: string, timeout = 10_000): Promise<void> {
    await until(() => this.out.includes(marker), () => `${marker}\n${this.out}\n${this.err}`, timeout);
  }

  /** The host closes the session. */
  async leave(): Promise<void> {
    this.child.stdin!.end();
    await until(() => this.child.exitCode !== null || this.child.signalCode !== null, () => `the session to end\n${this.err}`, 20_000);
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The real proxy with a stand-in engine, whose parts `engine` (source text, given its number `n`) can replace. */
function stubSession(engine = '', make = '', env: Record<string, string> = {}, canWrite = 'true'): Session {
  return new Session(['-e', `
    const { runLocalHandshakeProxy } = require(${JSON.stringify(PROXY)});
    const say = (s) => require('fs').writeSync(1, s + '\\n');
    const started = Date.now();
    let made = 0, retries = 0;
    runLocalHandshakeProxy({
      root: process.cwd(),
      getDaemonSocket: async () => { say('DAEMON ASKED ' + (++retries)); return null; },
      canWrite: () => ${canWrite},
      makeEngine: () => {
        const n = ++made;
        ${make}
        say('ENGINE ' + n);
        return {
          ensureInitialized: async () => {},
          isReadOnly: () => false,
          isSyncing: () => false,
          getToolHandler: () => ({ execute: async () => ({ content: [{ type: 'text', text: 'answer ' + n }] }) }),
          stop: async () => { say('STOPPED ' + n); },
          ${engine}
        };
      },
    });
  `], { CODEGRAPH_DAEMON_RETRY_MS: '100', CODEGRAPH_DAEMON_RETRY_MAX_MS: '100', ...env });
}

function writerSlotHeld(root: string): boolean {
  return fs.existsSync(path.join(root, '.codegraph', 'writer.pid'));
}

async function makeProject(): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fallback-watch-')));
  dirs.push(root);
  fs.writeFileSync(path.join(root, 'a.ts'), 'export function first() { return 1; }\n');
  (await CodeGraph.init(root, { index: true })).close();
  return root;
}

/** A real server that can start no daemon. */
function realSession(root: string, env: Record<string, string>, preload: string[] = []): Session {
  const preloads = [REFUSE_DAEMON_SPAWNS, ...preload].flatMap((file) => ['--require', file]);
  return new Session([...WASM_RUNTIME_FLAGS, ...preloads, BIN, 'serve', '--mcp', '--path', root], {
    CODEGRAPH_WATCH_DEBOUNCE_MS: '200', ...env,
  });
}

/** A first retry soon, the next one 8 seconds after it has failed. */
const EARLY_RETRY = { CODEGRAPH_DAEMON_RETRY_MS: '4000', CODEGRAPH_DAEMON_RETRY_MAX_MS: '600000' };
const NO_RETRY = { CODEGRAPH_DAEMON_RETRY_MS: '0' };

function addLaterFile(root: string): void {
  fs.writeFileSync(path.join(root, 'later.ts'), 'export function writtenLater() { return 4242; }\n');
}

/** Write a file and wait, asking nothing, until its function is in the index. */
async function editArrives(root: string, session: Session): Promise<void> {
  addLaterFile(root);
  const indexed = (): boolean => {
    const cg = CodeGraph.openSync(root, { readOnly: true });
    try { return cg.searchNodes('writtenLater').length > 0; } finally { cg.close(); }
  };
  await until(indexed, () => `the edit in the index (writer slot ${writerSlotHeld(root) ? 'held' : 'free'})\n${session.err}`, 25_000);
}

describe('a session serving in-process without a shared daemon', () => {
  it('starts its engine again when a retry finds no daemon, without waiting for a call', async () => {
    const session = stubSession();
    expect(await session.ask()).toBe('answer 1');
    // The retry hands the engine back; the daemon it then asks for is not there.
    await session.sees('STOPPED 1');
    await session.sees('ENGINE 2', 5_000);
  }, 30_000);

  it('tries again at the next retry when its engine cannot start again yet, and says nothing about it', async () => {
    // What a rebuild running at that moment does.
    const session = stubSession('', `if (n === 2) { say('REFUSED 2'); throw new Error('refused for now'); }`);
    await session.ask();
    await session.sees('REFUSED 2');
    await session.sees('ENGINE 3', 5_000);
    expect(session.err).not.toContain('refused for now');
    expect(session.out).not.toContain('"error"');
    expect(session.child.exitCode).toBeNull();
  }, 30_000);

  it('starts no engine for a session that was never asked anything', async () => {
    const session = stubSession();
    await session.sees('DAEMON ASKED 4');
    expect(session.out).not.toContain('ENGINE');
  }, 30_000);

  it('answers calls while a sync runs, and retries the daemon once that sync ends', async () => {
    // Stopping an engine waits for its sync, so a retry in the middle of one
    // would hold every call until it is over.
    const session = stubSession(`
      isSyncing: () => n === 1 && Date.now() - started < 3000,
      stop: async () => { while (n === 1 && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 25)); say('STOPPED ' + n); },
    `, '', { CODEGRAPH_DAEMON_RETRY_MAX_MS: '60000' });
    await session.ask();
    await new Promise((resolve) => setTimeout(resolve, 500)); // the first retry has come due
    const asked = Date.now();
    expect(await session.ask()).toBe('answer 1');
    expect(session.out).not.toContain('STOPPED 1');
    expect(Date.now() - asked).toBeLessThan(1_500);
    expect(session.out).not.toContain('DAEMON ASKED 2');
    await session.sees('STOPPED 1');
    await session.sees('DAEMON ASKED 2');
  }, 30_000);

  it('retries the daemon between two syncs when one follows the other without end', async () => {
    // A file rewritten in a loop: 400 ms of sync, then the watcher's shortest debounce.
    const session = stubSession(`isSyncing: () => (Date.now() - started) % 500 < 400,`, '', { CODEGRAPH_DAEMON_RETRY_MAX_MS: '60000' });
    await session.ask();
    await session.sees('DAEMON ASKED 2', 5_000);
  }, 30_000);

  it('waits no longer for a sync than the longest wait between retries', async () => {
    const session = stubSession('isSyncing: () => true,', '', { CODEGRAPH_DAEMON_RETRY_MAX_MS: '1000' });
    await session.ask();
    await session.sees('DAEMON ASKED 2', 8_000);
  }, 30_000);

  it('picks up an edit made after a retry, with nobody asking', async () => {
    const root = await makeProject();
    const session = realSession(root, EARLY_RETRY);
    await session.ask();
    await until(() => !writerSlotHeld(root), () => `the retry to hand the writer slot back\n${session.err}`, 20_000);
    await editArrives(root, session);
  }, 90_000);

  it('picks up an edit when it never retries the daemon', async () => {
    const root = await makeProject();
    const session = realSession(root, NO_RETRY);
    await session.ask();
    await editArrives(root, session);
  }, 90_000);

  it('answers, reading only, when another session claims the project first', async () => {
    const root = await makeProject();
    const session = realSession(root, NO_RETRY, [LOSE_THE_CLAIM]);
    expect(await session.ask('codegraph_explore', { query: 'first' }), session.err).toContain('return 1');
    expect(session.err).toContain('Serving reads in-process without auto-sync');
    expect(session.out).not.toContain('"error"');
  }, 60_000);
});

describe('a session serving read-only next to the process that keeps the index up to date', () => {
  const READ_ONLY = 'Serving reads in-process without auto-sync';
  const later = (session: Session): Promise<string> => session.ask('codegraph_explore', { query: 'writtenLater' });

  it('takes its place once it has left', async () => {
    const root = await makeProject();
    const first = realSession(root, NO_RETRY);
    await first.ask();
    const second = realSession(root, NO_RETRY);
    await second.ask();
    expect(second.err).toContain(READ_ONLY);
    await first.leave();
    addLaterFile(root);
    expect(await later(second), second.err).toContain('return 4242');
    expect(writerSlotHeld(root)).toBe(true);
  }, 90_000);

  it('takes its place when that was a session back from a retry', async () => {
    const root = await makeProject();
    const first = realSession(root, EARLY_RETRY);
    // Started now, so it has given up on a daemon by the time it is asked.
    const second = realSession(root, NO_RETRY);
    await first.ask();
    await until(() => !writerSlotHeld(root), () => `the retry to hand the writer slot back\n${first.err}`, 20_000);
    await until(() => writerSlotHeld(root), () => `the first session to take it again\n${first.err}`, 20_000);
    await second.ask();
    expect(second.err).toContain(READ_ONLY);
    await first.leave();
    addLaterFile(root);
    expect(await later(second), second.err).toContain('return 4242');
  }, 90_000);

  it('takes its place at its next retry when nobody asks, and only then', async () => {
    // Engine 1 only reads; its writer leaves after a second.
    const session = stubSession('isReadOnly: () => n === 1,', `if (n > 1 && Date.now() - started < 1000) say('TOO EARLY');`,
      {}, 'Date.now() - started > 1000');
    expect(await session.ask()).toBe('answer 1');
    await session.sees('ENGINE 2');
    await session.sees('STOPPED 1');
    expect(session.out).not.toContain('TOO EARLY');
    expect(await session.ask()).not.toBe('answer 1');
  }, 30_000);

  it('answers from the engine it has when a new one cannot start after all', async () => {
    const session = stubSession('isReadOnly: () => n === 1,', `if (n === 2) { say('REFUSED 2'); throw new Error('claimed by another'); }`, NO_RETRY);
    expect(await session.ask()).toBe('answer 1');
    expect(await session.ask()).toBe('answer 1');
    expect(session.out).toContain('REFUSED 2');
    expect(session.out).not.toContain('STOPPED 1');
    // Free again at the next call, which takes it.
    expect(await session.ask()).toBe('answer 3');
  }, 30_000);
});

describe('writer ownership on the initial in-process fallback', () => {
  const supportsBirth = process.platform === 'linux' || process.platform === 'darwin';
  const domain = (boot: string): string => process.platform === 'linux' ? `linux:${boot}:1:1` : `darwin:${boot}`;
  const boot = domain('11111111-1111-1111-1111-111111111111');
  const foreignBoot = domain('22222222-2222-2222-2222-222222222222');

  it.each([
    ...(supportsBirth ? [
      { identity: 'a reused PID', recorded: `${boot}:1`, observed: `${boot}:2`, canWrite: true },
      { identity: 'the same live writer', recorded: `${boot}:2`, observed: `${boot}:2`, canWrite: false },
      { identity: 'an unavailable birth', recorded: `${boot}:1`, observed: undefined, canWrite: false },
      { identity: 'another boot', recorded: `${foreignBoot}:1`, observed: `${boot}:2`, canWrite: false },
    ] : []),
    { identity: 'a legacy writer without a recorded birth', recorded: undefined, observed: undefined, canWrite: false },
  ])('handles $identity', async ({ recorded, observed, canWrite }) => {
    const root = await makeProject();
    const writerPath = getWriterPidPath(root);
    const lock = JSON.stringify({ pid: process.pid, mode: 'direct', startedAt: 1, processBirth: recorded });
    fs.writeFileSync(writerPath, lock);

    // Replace the OS birth lookup for the test process only. The launcher still
    // probes real PID liveness and compares and acquires the lock itself.
    const preload = path.join(path.dirname(writerPath), 'writer-birth.cjs');
    fs.writeFileSync(preload, `
      const birth = require(${JSON.stringify(PROCESS_BIRTH)});
      const readBirth = birth.readProcessBirth;
      birth.readProcessBirth = (pid) => pid === ${process.pid} ? ${JSON.stringify(observed)} : readBirth(pid);
    `);
    const session = realSession(root, NO_RETRY, [preload]);
    expect(await session.ask('codegraph_explore', { query: 'first' }), session.err).toContain('return 1');

    if (canWrite) {
      expect(readWriterLock(root), session.err).toMatchObject({ pid: session.child.pid, mode: 'fallback' });
      await editArrives(root, session);
    } else {
      expect(session.err).toContain(`writer lock held by PID ${process.pid} (direct mode)`);
      expect(fs.readFileSync(writerPath, 'utf8')).toBe(lock);
    }
  }, 60_000);

  it('still refuses an in-process fallback beside a live legacy daemon', async () => {
    const root = await makeProject();
    const pidPath = getDaemonPidPath(root);
    fs.writeFileSync(pidPath, `${process.pid}\n`);

    const session = realSession(root, NO_RETRY);
    expect(await session.request('codegraph_status')).toMatchObject({
      error: { message: expect.stringContaining('live legacy daemon') },
    });
    expect(fs.readFileSync(pidPath, 'utf8')).toBe(`${process.pid}\n`);
    expect(writerSlotHeld(root)).toBe(false);
  }, 60_000);
});
