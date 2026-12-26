import { afterEach, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodeGraph } from '../src';
import { getWriterPidPath, readWriterLock } from '../src/mcp/writer-lock';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
const preloads = ['refuse-detached-spawns.cjs', 'writer-claim-barrier.cjs'].flatMap(
  (name) => ['--require', path.join(__dirname, 'fixtures', name)],
);
const readerMessage = 'Serving reads in-process without auto-sync';
type Response = { id: number; error?: unknown; result?: { isError?: boolean; content: Array<{ text: string }> } };

async function until(check: () => boolean, describeWait: () => string): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${describeWait()}`);
    await sleep(20);
  }
}

function startSession(root: string, barrier: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_PROMPT_HOOK: '1',
    CODEGRAPH_NO_WATCHDOG: '1', CODEGRAPH_PPID_POLL_MS: '0', CODEGRAPH_STARTUP_HANDSHAKE_TIMEOUT_MS: '0',
    CODEGRAPH_DAEMON_RETRY_MS: '0', CODEGRAPH_TEST_WRITER_BARRIER: barrier,
  };
  delete env.CODEGRAPH_NO_DAEMON;
  delete env.CODEGRAPH_DAEMON_INTERNAL;
  const child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, ...preloads, bin, 'serve', '--mcp', '--path', root], { env });
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  let stderr = '';
  let output = '';
  let nextId = 1;
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  child.on('error', (error) => { stderr += String(error); });
  child.stdin.on('error', (error) => { stderr += String(error); });
  const send = (message: object): void => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  };
  send({
    id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  });

  return {
    pid: child.pid!,
    stderr: () => stderr,
    async explore(query: string, source: string): Promise<void> {
      const id = ++nextId;
      send({ id, method: 'tools/call', params: { name: 'codegraph_explore', arguments: { query } } });
      let response: Response | undefined;
      await until(() => {
        const lines = output.split('\n').slice(0, -1);
        response = lines.map((line) => JSON.parse(line) as Response).find((message) => message.id === id);
        return response !== undefined;
      }, () => `PID ${child.pid} to answer ${query}\n${stderr}`);
      const diagnostic = `${JSON.stringify(response)}\n${stderr}`;
      expect(response!.error, diagnostic).toBeUndefined();
      expect(response!.result?.isError, diagnostic).not.toBeTruthy();
      expect(response!.result?.content[0]?.text, diagnostic).toContain(source);
    },
    async leave(): Promise<void> {
      child.stdin.end();
      expect(await closed, stderr).toEqual({ code: 0, signal: null });
    },
    async stop(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}

const sessions: ReturnType<typeof startSession>[] = [];
let scratch: string | undefined;

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.stop()));
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
});

it('serves four simultaneous fallback callers and elects one new writer when the first leaves', async () => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fallback-race-')));
  const root = path.join(scratch, 'project');
  const barrier = path.join(scratch, 'barrier');
  const stageFile = path.join(barrier, 'stage');
  fs.mkdirSync(root);
  fs.mkdirSync(barrier);
  fs.writeFileSync(stageFile, '');
  fs.writeFileSync(path.join(root, 'first.ts'), 'export function firstRace() { return 19429; }\n');
  fs.writeFileSync(path.join(root, 'second.ts'), 'export function secondRace() { return 58137; }\n');
  (await CodeGraph.init(root, { index: true })).close();

  const firstCallers = Array.from({ length: 4 }, () => startSession(root, barrier));
  sessions.push(...firstCallers);
  const fifth = startSession(root, barrier);
  sessions.push(fifth);

  async function race(stage: string, callers: typeof sessions, source: string) {
    const raceDir = path.join(barrier, stage);
    const arrived = path.join(raceDir, 'arrived');
    fs.mkdirSync(arrived, { recursive: true });
    fs.writeFileSync(stageFile, stage);
    const before = callers.map((caller) => caller.stderr().length);
    const release = async () => {
      const pids = callers.map(({ pid }) => String(pid)).sort();
      await until(() => pids.every((pid) => fs.existsSync(path.join(arrived, pid))),
        () => `all four writer contenders in ${stage}\n${callers.map((session) => session.stderr()).join('\n')}`);
      expect(fs.readdirSync(arrived).sort()).toEqual(pids);
      expect(fs.existsSync(getWriterPidPath(root))).toBe(false);
      fs.writeFileSync(path.join(raceDir, 'release'), '');
    };
    await Promise.all([release(), ...callers.map((caller) => caller.explore(stage, source))]);

    const holder = readWriterLock(root);
    const writer = callers.find(({ pid }) => pid === holder?.pid);
    expect(holder?.mode).toBe('fallback');
    expect(writer).toBeDefined();
    const isReader = (index: number) => callers[index]!.stderr().slice(before[index]).includes(readerMessage);
    await until(() => callers.every((caller, index) => caller === writer || isReader(index)),
      () => `three read-only sessions in ${stage}\n${callers.map((caller) => caller.stderr()).join('\n')}`);
    expect(isReader(callers.indexOf(writer!))).toBe(false);
    fs.writeFileSync(stageFile, '');
    return writer!;
  }

  const firstWriter = await race('firstRace', firstCallers, 'return 19429');
  const firstReaders = firstCallers.filter((session) => session !== firstWriter);
  await fifth.explore('firstRace', 'return 19429');
  await until(() => fifth.stderr().includes(readerMessage), () => `the fifth caller to serve reads\n${fifth.stderr()}`);
  expect(readWriterLock(root)?.pid).toBe(firstWriter.pid);
  await firstWriter.leave();
  expect(fs.existsSync(getWriterPidPath(root))).toBe(false);

  await race('secondRace', [...firstReaders, fifth], 'return 58137');
  await Promise.all([...firstReaders, fifth].map((session) => session.leave()));
  expect(fs.existsSync(getWriterPidPath(root))).toBe(false);
}, 28_000);
