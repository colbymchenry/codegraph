import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { stopDaemonAt, isProcessAlive } from '../src/mcp/daemon-registry';
import { getWriterPidPath, readWriterLock, releaseWriterLock, tryAcquireWriterLock } from '../src/mcp/writer-lock';
import { recordedPids, recordSpawns, removeSpawnLog } from './daemon-candidates';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';
import { INDEX_VERSION_WARNING_PREFIX } from '../src/mcp/index-version-warning';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
let root: string;
let children: ChildProcessWithoutNullStreams[];
/** Projects a test made outside `root`, removed after it. */
const extraDirs: string[] = [];
const env = { ...process.env, CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1',
  CODEGRAPH_NO_PROMPT_HOOK: '1', CODEGRAPH_NO_DAEMON: '', CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: '60000' };

async function until<T>(fn: () => T, timeout = 20000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value as NonNullable<T>;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for process/response');
}
/** Preload that keeps a launcher from ever reaching a daemon (it serves in-process). */
const REFUSE_DAEMON_SPAWNS = path.resolve(__dirname, 'fixtures/refuse-detached-spawns.cjs');
function start(args: string[], extraEnv: NodeJS.ProcessEnv = {}, preloads: string[] = [], cwd = root) {
  // Record the daemons a launcher spawns, for the teardown.
  const recorder = recordSpawns(root);
  const required = preloads.flatMap(p => ['--require', p]);
  const child = spawn(process.execPath, ['--liftoff-only', ...required, ...recorder.args, bin, ...args],
    { cwd, env: { ...env, ...extraEnv, ...recorder.env } });
  children.push(child);
  let out = '', err = '';
  child.stdout.on('data', b => out += b);
  child.stderr.on('data', b => err += b);
  child.stdin.on('error', () => {});
  return { child, output: () => out, errors: () => err };
}
type Server = ReturnType<typeof start>;
function send(server: Server, id: number, method: string, params: unknown = {}) {
  server.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
}
async function response(server: Server, id: number, timeout?: number) {
  return until(() => server.output().split('\n').map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).find(m => m?.id === id), timeout);
}
async function client() {
  const server = start(['serve', '--mcp', '--path', root]);
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  expect((await response(server, 2)).result.isError).not.toBe(true);
  return server;
}
async function rebuild(dir = root) {
  const cmd = start(['index', '--quiet'], {}, [], dir);
  await until(() => cmd.child.exitCode !== null || cmd.child.signalCode !== null, 60000);
  expect(cmd.errors()).not.toContain('Failed to index');
  expect(cmd.child.exitCode).toBe(0);
}
beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-')));
  children = [];
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() {}\n');
  const cg = await CodeGraph.init(root);
  await cg.indexAll();
  cg.close();
});
afterEach(async () => {
  releaseWriterLock(root, 'rebuild.pid');
  // Close each launcher's stdin and let it exit; never kill one. A launcher
  // serving calls in-process retries its daemon on a timer, and a retry that
  // comes due during a call spawns the daemon as soon as that call answers,
  // just as this teardown begins. On Windows a launcher killed mid-spawn leaves
  // that daemon suspended for good: it never runs, so no daemon.pid names it
  // and nothing can stop it.
  for (const child of children) child.stdin.end();
  await until(() => children.every(c => c.exitCode !== null || c.signalCode !== null), 30000);
  // Then stop every daemon the launchers recorded. One spawned as its launcher
  // exited may still be starting, and stopDaemonAt leaves a daemon running
  // until it answers, so keep at it until all have exited.
  const end = Date.now() + 30000;
  while (recordedPids(root).some(isProcessAlive)) {
    if (Date.now() > end) throw new Error(`Daemons ${recordedPids(root).filter(isProcessAlive).join(', ')} are still running`);
    await stopDaemonAt(root, { preserveUnverified: true });
    await new Promise(r => setTimeout(r, 25));
  }
  removeSpawnLog(root);
  for (const dir of extraDirs.splice(0)) {
    releaseWriterLock(dir, 'rebuild.pid');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}, 90000);

it.runIf(process.platform === 'win32')('rebuilds after the real MCP client closes with SQLite held by its daemon (#1325)', async () => {
  const server = await client();
  const pid = JSON.parse(fs.readFileSync(path.join(root, '.codegraph/daemon.pid'), 'utf8')).pid;
  server.child.stdin.end();
  await until(() => server.child.exitCode !== null);
  expect(isProcessAlive(pid)).toBe(true);
  await rebuild();
  expect(isProcessAlive(pid)).toBe(false);
  const cg = CodeGraph.openSync(root);
  try { expect(cg.searchNodes('originalSymbol').length).toBeGreaterThan(0); }
  finally { cg.close(); }
}, 90000);

it('keeps an active client from reopening SQLite during rebuild and serves the new graph afterward', async () => {
  const server = await client();
  // Hold the exact CLI rebuild fence to deterministically exercise a request
  // arriving between daemon termination and database recreation.
  expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  expect((await stopDaemonAt(root)).outcome).toMatch(/term|kill/);
  await until(() => server.errors().includes('connection lost'));
  send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  // Guidance, never a JSON-RPC error or isError: the agent asks again.
  const during = await response(server, 3);
  expect(during.error).toBeUndefined();
  expect(during.result.isError).not.toBe(true);
  expect(during.result.content[0].text).toContain('index is being built right now');
  expect(readWriterLock(root)?.mode).not.toBe('fallback');
  releaseWriterLock(root, 'rebuild.pid');
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function replacementSymbol() {}\n');
  await rebuild();
  send(server, 4, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'replacementSymbol' } });
  const reply = await response(server, 4);
  expect(reply.error).toBeUndefined();
  expect(reply.result.isError).not.toBe(true);
  expect(JSON.stringify(reply.result)).toContain('replacementSymbol');
}, 90000);

it('rebuilds an out-of-date index the agent was told about while its session stays up, and the next answer has no note', async () => {
  // What the one-time note tells an agent to do on the user's yes: run
  // `codegraph index` from its own shell while this MCP session has the
  // project open through the shared daemon.
  const stale = CodeGraph.openSync(root);
  const writer = stale as unknown as { queries: { setMetadata(key: string, value: string): void } };
  writer.queries.setMetadata('indexed_with_version', '0.1.0');
  writer.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION - 1));
  stale.close();

  const server = start(['serve', '--mcp', '--path', root]);
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  const first = await response(server, 2);
  expect(first.result.isError).not.toBe(true);
  expect(first.result.content[0].text.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
  expect(first.result.content[0].text).toContain('`codegraph index`');

  await rebuild();

  send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  const next = await response(server, 3);
  expect(next.error).toBeUndefined();
  expect(next.result.isError).not.toBe(true);
  expect(next.result.content[0].text).not.toContain(INDEX_VERSION_WARNING_PREFIX);
  expect(next.result.content[0].text).toContain('originalSymbol');
  // Answered from the rebuilt index: it carries the running engine's stamp.
  send(server, 4, 'tools/call', { name: 'codegraph_status', arguments: {} });
  const status = (await response(server, 4)).result.content[0].text;
  expect(status).toContain(`(extraction ${EXTRACTION_VERSION})`);
  expect(status).toContain('**Re-index recommended:** no');
}, 90000);

/**
 * The descriptors process `pid` holds on the project's database files
 * (`codegraph.db`, its `-wal` and `-shm`) as `<fd> <path>`, memory maps
 * included (fd `mem` or `txt`); null where they can't be listed (Windows:
 * there `codegraph index` deleting the database is the check, since one open
 * handle makes that delete fail).
 */
function databaseHandles(pid: number, project = root): string[] | null {
  const dir = path.join(project, '.codegraph') + path.sep;
  const isDb = (p: string) => p.startsWith(dir) && path.basename(p).startsWith('codegraph.db');
  if (process.platform === 'linux') {
    const held: string[] = [];
    for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
      try {
        const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (isDb(target)) held.push(`${fd} ${target}`);
      } catch { /* closed meanwhile */ }
    }
    for (const line of fs.readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n')) {
      const file = line.slice(line.indexOf('/'));
      if (line.includes('/') && isDb(file)) held.push(`mem ${file}`);
    }
    return held;
  }
  if (process.platform === 'darwin') {
    const out = spawnSync('lsof', ['-n', '-P', '-p', String(pid), '-F', 'fn'], { encoding: 'utf8' }).stdout ?? '';
    const held: string[] = [];
    let fd = '?';
    for (const line of out.split('\n')) {
      if (line.startsWith('f')) fd = line.slice(1);
      else if (line.startsWith('n') && isDb(line.slice(1))) held.push(`${fd} ${line.slice(1)}`);
    }
    return held;
  }
  return null;
}

/**
 * How many SQLite connections `pid` has open on the project's database: each
 * opens the `-wal` file once. A direct or fallback server has its own, and
 * one per query-pool worker that has started.
 */
function databaseConnections(pid: number, project = root): number | null {
  const held = databaseHandles(pid, project);
  return held && held.filter(h => /^\d+ /.test(h) && h.endsWith('codegraph.db-wal')).length;
}

/** Stamp the index as one an older engine built, so the session's first answer carries the note. */
function stampOutOfDate(project = root): void {
  const stale = CodeGraph.openSync(project);
  const writer = stale as unknown as { queries: { setMetadata(key: string, value: string): void } };
  writer.queries.setMetadata('indexed_with_version', '0.1.0');
  writer.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION - 1));
  stale.close();
}

/** Every shape a tool call can fail in that teaches an agent to stop calling: none of them. */
function expectSuccessShaped(reply: { error?: unknown; result?: { isError?: boolean } }): void {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).not.toBe(true);
}

/**
 * A server that holds the project on its own — the MCP host's own process —
 * steps aside for `codegraph index` and comes back. Held here by hand first
 * (the test takes `rebuild.pid`, as the rebuild does before anything else), so
 * the step-aside can be looked at while it lasts, then for real.
 */
async function stepsAsideAndComesBack(server: Server, mode: 'direct' | 'fallback'): Promise<void> {
  const serverPid = server.child.pid!;
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  // A launcher gives an unreachable daemon a few seconds before serving in-process.
  const first = await response(server, 2, 60000);
  expectSuccessShaped(first);
  // The note tells the agent to run the rebuild, whoever serves the project.
  const note = first.result.content[0].text.split('\n\n')[0];
  expect(note.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
  expect(note).toContain(`If they say yes, run \`codegraph index\` in the project root (${root})`);
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.mode === mode && readWriterLock(root)?.ready);
  // Wait for the query pool's first worker to have its own connection open, so
  // stepping aside has to close that one too (where descriptors can be listed).
  if (databaseConnections(serverPid) !== null) await until(() => (databaseConnections(serverPid) ?? 0) >= 2, 30000);

  // The rebuild's first step: its lock. The server lets the writer lock go.
  expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  try {
    await until(() => server.errors().includes('Stepped aside for the rebuild'), 30000);
    expect(readWriterLock(root)).toBeNull();
    // Not one handle on the database is left: on Windows a single one makes
    // the rebuild's delete of it fail.
    expect(databaseHandles(serverPid) ?? []).toEqual([]);
    send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
    const during = await response(server, 3);
    expectSuccessShaped(during);
    expect(during.result.content[0].text).toContain('index is being built right now');
  } finally {
    releaseWriterLock(root, 'rebuild.pid');
  }
  // Back: the writer lock in its own mode, the index open again.
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.ready, 30000);
  expect(readWriterLock(root)?.mode).toBe(mode);
  const back = databaseHandles(serverPid);
  if (back) expect(back.length).toBeGreaterThan(0);

  // The real rebuild, from another process, while the session stays up.
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() {}\nexport function rebuiltSymbol() {}\n');
  await rebuild();
  expect(server.child.exitCode).toBeNull();
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.ready, 30000);
  send(server, 4, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'rebuiltSymbol' } });
  const next = await response(server, 4);
  expectSuccessShaped(next);
  expect(next.result.content[0].text).not.toContain(INDEX_VERSION_WARNING_PREFIX);
  expect(next.result.content[0].text).toContain('rebuiltSymbol');
  send(server, 5, 'tools/call', { name: 'codegraph_status', arguments: {} });
  const status = (await response(server, 5)).result.content[0].text;
  expect(status).toContain(`(extraction ${EXTRACTION_VERSION})`);
  expect(status).toContain('**Re-index recommended:** no');

  // The watcher is live again: an edit is synced without a call asking for it.
  const synced = server.errors().split('Auto-synced').length;
  fs.writeFileSync(path.join(root, 'later.ts'), 'export function addedAfterRebuild() {}\n');
  await until(() => server.errors().split('Auto-synced').length > synced, 30000);
  send(server, 6, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'addedAfterRebuild' } });
  const edited = await response(server, 6);
  expectSuccessShaped(edited);
  expect(edited.result.content[0].text).toContain('later.ts');
  expect(server.child.exitCode).toBeNull();
}

it('steps aside for `codegraph index` when its own server holds the project in direct mode, and comes back', async () => {
  stampOutOfDate();
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  await stepsAsideAndComesBack(server, 'direct');
}, 120000);

it('steps aside for `codegraph index` when a launcher serves the project in-process without a daemon, and comes back', async () => {
  stampOutOfDate();
  // No daemon can be reached, and the launcher does not retry: the session is
  // served in-process for its whole life, as the project's `fallback` writer.
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_DAEMON_RETRY_MS: '0' }, [REFUSE_DAEMON_SPAWNS]);
  await stepsAsideAndComesBack(server, 'fallback');
  expect(server.errors()).toContain('serving this session in-process');
}, 120000);

it('comes back after a rebuild that is killed halfway', async () => {
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  const serverPid = server.child.pid!;
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  expectSuccessShaped(await response(server, 2));
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.ready);
  // A rebuild that takes its lock and then the writer lock, as `codegraph
  // index` does, and is killed before it releases either.
  const writerLock = path.resolve(__dirname, '../dist/mcp/writer-lock.js');
  const rebuildScript = [
    `const lock = require(${JSON.stringify(writerLock)});`,
    `const root = ${JSON.stringify(root)};`,
    "lock.tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid');",
    "const t = setInterval(() => { if (lock.tryAcquireWriterLock(root, 'rebuild').kind === 'acquired') { clearInterval(t); console.log('holding'); } }, 25);",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const killed = spawn(process.execPath, ['-e', rebuildScript], { env });
  let said = '';
  killed.stdout.on('data', b => said += b);
  try {
    await until(() => said.includes('holding'), 30000);
    send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
    const during = await response(server, 3);
    expectSuccessShaped(during);
    expect(during.result.content[0].text).toContain('index is being built right now');
  } finally {
    killed.kill('SIGKILL');
  }
  await until(() => killed.exitCode !== null || killed.signalCode !== null);
  // Both locks are left naming a process that is gone: that rebuild is over.
  expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(killed.pid);
  await until(() => readWriterLock(root)?.pid === serverPid, 30000);
  send(server, 4, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  const after = await response(server, 4);
  expectSuccessShaped(after);
  expect(after.result.content[0].text).toContain('originalSymbol');
  expect(server.child.exitCode).toBeNull();
  // The next `codegraph index` clears what the killed one left.
  await rebuild();
}, 120000);

/**
 * An indexed project with `<prefix>Main` and `<prefix>Helper`: in `parent`, or
 * in a temporary folder of its own (removed after the test).
 */
async function indexedProject(prefix: string, parent?: string): Promise<string> {
  const dir = parent ? path.join(parent, prefix) : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-pp-')));
  if (!parent) extraDirs.push(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.ts'), `export function ${prefix}Main() {}\nexport function ${prefix}Helper() {}\n`);
  const cg = await CodeGraph.init(dir);
  await cg.indexAll();
  cg.close();
  return dir;
}

/**
 * A server that holds `rebuilt` only through `projectPath` steps aside for a
 * rebuild of it — that project's handles and writer lock only — while `other`
 * goes on being served, and reopens it on the first call after the rebuild.
 * `holder` names the process that holds the project: the session's own, or the
 * shared daemon.
 */
async function projectPathStepsAside(
  server: Server, rebuilt: string, otherArgs: Record<string, unknown>, holder: () => number,
): Promise<void> {
  stampOutOfDate(rebuilt);
  let id = 1;
  const call = async (name: string, args: Record<string, unknown>) => {
    send(server, ++id, 'tools/call', { name, arguments: args });
    return response(server, id, 60000);
  };
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  const first = await call('codegraph_explore', { query: 'rebuiltMain', projectPath: rebuilt });
  expectSuccessShaped(first);
  expect(first.result.content[0].text.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
  expect(first.result.content[0].text).toContain(`If they say yes, run \`codegraph index\` in the project root (${rebuilt})`);
  expect((await call('codegraph_explore', otherArgs)).result.content[0].text).toContain('otherMain');
  const pid = holder();
  // Its lease holds the project's writer lock in fallback mode, which the rebuild waits on.
  await until(() => readWriterLock(rebuilt)?.pid === pid && readWriterLock(rebuilt)?.mode === 'fallback' && readWriterLock(rebuilt)?.ready, 30000);
  // A query worker's own connection to it too, where descriptors can be listed.
  if (databaseConnections(pid, rebuilt) !== null) {
    const end = Date.now() + 60000;
    while ((databaseConnections(pid, rebuilt) ?? 0) < 2) {
      if (Date.now() > end) throw new Error('No query worker opened the project');
      await call('codegraph_explore', { query: 'rebuiltHelper', projectPath: rebuilt });
      await new Promise(r => setTimeout(r, 100));
    }
  }

  expect(tryAcquireWriterLock(rebuilt, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  try {
    await until(() => readWriterLock(rebuilt) === null, 30000);
    // Not one handle on that project's database is left, the worker's included.
    expect(databaseHandles(pid, rebuilt) ?? []).toEqual([]);
    const during = await call('codegraph_explore', { query: 'rebuiltMain', projectPath: rebuilt });
    expectSuccessShaped(during);
    expect(during.result.content[0].text).toContain('index is being built right now');
    // The other project is served meanwhile.
    const elsewhere = await call('codegraph_explore', otherArgs);
    expectSuccessShaped(elsewhere);
    expect(elsewhere.result.content[0].text).toContain('otherMain');
  } finally {
    releaseWriterLock(rebuilt, 'rebuild.pid');
  }

  // The real rebuild, from another process, while the session stays up.
  fs.writeFileSync(path.join(rebuilt, 'app.ts'), 'export function rebuiltMain() {}\nexport function rebuiltAgain() {}\n');
  await rebuild(rebuilt);
  expect(server.child.exitCode).toBeNull();
  const next = await call('codegraph_explore', { query: 'rebuiltAgain', projectPath: rebuilt });
  expectSuccessShaped(next);
  expect(next.result.content[0].text).not.toContain(INDEX_VERSION_WARNING_PREFIX);
  expect(next.result.content[0].text).toContain('rebuiltAgain');
  const status = (await call('codegraph_status', { projectPath: rebuilt })).result.content[0].text;
  expect(status).toContain(`(extraction ${EXTRACTION_VERSION})`);
  expect(status).toContain('**Re-index recommended:** no');
  // Reopened with its watcher: an edit is synced without a call asking for it.
  await until(() => readWriterLock(rebuilt)?.pid === pid && readWriterLock(rebuilt)?.ready, 30000);
  fs.writeFileSync(path.join(rebuilt, 'later.ts'), 'export function rebuiltLater() {}\n');
  const end = Date.now() + 30000;
  for (;;) {
    const found = await call('codegraph_explore', { query: 'rebuiltLater', projectPath: rebuilt });
    if (found.result.content[0].text.includes('later.ts')) break;
    if (Date.now() > end) throw new Error('The watcher never synced the edit');
    await new Promise(r => setTimeout(r, 500));
  }
  expect(server.child.exitCode).toBeNull();
}

it('steps aside for a sub-project it reaches only by projectPath, in a workspace with no index of its own', async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-ws-')));
  extraDirs.push(ws);
  const rebuilt = await indexedProject('rebuilt', ws);
  const other = await indexedProject('other', ws);
  const server = start(['serve', '--mcp', '--path', ws], { CODEGRAPH_NO_DAEMON: '1' }, [], ws);
  await projectPathStepsAside(server, rebuilt, { query: 'otherMain', projectPath: other }, () => server.child.pid!);
}, 150000);

it('a launcher serving in-process steps aside for a second project it reaches by projectPath, and serves its own meanwhile', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function otherMain() {}\n');
  await rebuild();
  const rebuilt = await indexedProject('rebuilt');
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_DAEMON_RETRY_MS: '0' }, [REFUSE_DAEMON_SPAWNS]);
  await projectPathStepsAside(server, rebuilt, { query: 'otherMain' }, () => server.child.pid!);
  expect(server.errors()).toContain('serving this session in-process');
}, 150000);

it('the shared daemon steps aside for a second project it reaches by projectPath, and serves its own meanwhile', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function otherMain() {}\n');
  await rebuild();
  const rebuilt = await indexedProject('rebuilt');
  const server = start(['serve', '--mcp', '--path', root]);
  await projectPathStepsAside(server, rebuilt, { query: 'otherMain' },
    () => JSON.parse(fs.readFileSync(path.join(root, '.codegraph/daemon.pid'), 'utf8')).pid);
}, 150000);

it('preserves a foreign writer and the existing database', async () => {
  // This process stands in for a server that never steps aside, such as one
  // older than the hand-over: the rebuild waits for it, then gives up.
  expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
  const before = fs.readFileSync(path.join(root, '.codegraph/codegraph.db'));
  try {
    const cmd = start(['index'], { CODEGRAPH_REBUILD_WAIT_MS: '1000' });
    await until(() => cmd.child.exitCode !== null);
    expect(cmd.child.exitCode).toBe(1);
    expect(cmd.output()).toContain(`Waiting up to 1s for the CodeGraph server with PID ${process.pid} (direct mode) to step aside`);
    expect(cmd.errors()).toContain('writer lock held');
    expect(cmd.errors()).toContain('did not step aside for the rebuild within 1s');
    expect(readWriterLock(root)?.pid).toBe(process.pid);
    expect(fs.readFileSync(path.join(root, '.codegraph/codegraph.db'))).toEqual(before);
  } finally { releaseWriterLock(root); }
}, 30000);

/** Preload that stops a `codegraph index` or `init` in the middle until the test lets it go on. */
const HOLD_INDEX = path.resolve(__dirname, 'fixtures/hold-index.cjs');

/** Where a held index says it is held, and waits to be let go: beside the project. */
function holdFile(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-hold-')));
  extraDirs.push(dir);
  return path.join(dir, 'hold');
}

/** Start a server on `root` while the project is being indexed, and return its answers' text. */
async function startDuringIndex(serverEnv: NodeJS.ProcessEnv, preloads: string[] = [], where: { args: string[]; cwd: string } = { args: ['--path', root], cwd: root }) {
  const server = start(['serve', '--mcp', ...where.args], serverEnv, preloads, where.cwd);
  let id = 0;
  const request = async (method: string, params: unknown) => {
    send(server, ++id, method, params);
    const n = id;
    await until(() => server.child.exitCode !== null || server.output().includes(`"id":${n}`), 30000);
    expect(server.child.exitCode, server.errors()).toBeNull();
    return response(server, n);
  };
  const ask = async (query: string, args: Record<string, unknown> = {}, tool = 'codegraph_explore'): Promise<string> => {
    const reply = await request('tools/call', { name: tool, arguments: { ...(tool === 'codegraph_explore' ? { query } : {}), ...args } });
    expectSuccessShaped(reply);
    return reply.result.content[0].text;
  };
  await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rebuild-test', version: '1' } });
  return { server, ask };
}

/** Every call is told of the rebuild, and nothing of the server's has the database open. */
async function expectWaiting({ server, ask }: Awaited<ReturnType<typeof startDuringIndex>>, query: string): Promise<void> {
  // Twice around the monitor's second, before and after it steps aside.
  for (let round = 0; round < 2; round++) {
    for (const answer of [await ask(query), await ask(query, { projectPath: root }), await ask(query, {}, 'codegraph_status')]) {
      expect(answer).toContain('index is being built right now');
      expect(answer).not.toContain(INDEX_VERSION_WARNING_PREFIX);
    }
    expect(databaseHandles(server.child.pid!) ?? []).toEqual([]);
    expect(readWriterLock(root)?.pid).not.toBe(server.child.pid);
    await new Promise(r => setTimeout(r, 1500));
  }
}

/** With no call to prompt it, the server opens the project again and syncs an edit. */
async function expectBackByItself({ server, ask }: Awaited<ReturnType<typeof startDuringIndex>>): Promise<void> {
  await until(() => readWriterLock(root)?.pid === server.child.pid && readWriterLock(root)?.ready, 30000);
  const synced = server.errors().split('Auto-synced').length;
  fs.writeFileSync(path.join(root, 'later.ts'), 'export function addedAfterRebuild() {}\n');
  await until(() => server.errors().split('Auto-synced').length > synced, 30000);
  expect(await ask('addedAfterRebuild')).toContain('later.ts');
  expect(server.child.exitCode).toBeNull();
}

/** `codegraph index` on `root`, stopped halfway; `finish` lets it go on and waits for it. */
async function indexHeld(): Promise<{ child: ChildProcessWithoutNullStreams; finish: () => Promise<void> }> {
  const hold = holdFile();
  const index = start(['index', '--quiet'], { CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CG_TEST_HOLD: hold }, [HOLD_INDEX]);
  await until(() => fs.existsSync(`${hold}.held`), 60000);
  return { child: index.child, finish: async () => {
    fs.writeFileSync(`${hold}.go`, '');
    await until(() => index.child.exitCode !== null || index.child.signalCode !== null, 60000);
  } };
}

it('a direct-mode server that starts while `codegraph index` runs answers with the guidance, and serves and watches once it is done', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  const index = await indexHeld();
  try {
    const session = await startDuringIndex({ CODEGRAPH_NO_DAEMON: '1' });
    await expectWaiting(session, 'originalSymbol');
    expect(index.child.exitCode).toBeNull();
    await index.finish();
    expect(index.child.exitCode).toBe(0);
    await expectBackByItself(session);
    expect(await session.ask('originalSymbol')).toContain('function originalSymbol');
  } finally { await index.finish(); }
}, 120000);

it('a direct-mode server that starts while `codegraph index` runs is not left waiting by one that is killed', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  const index = await indexHeld();
  try {
    const session = await startDuringIndex({ CODEGRAPH_NO_DAEMON: '1' });
    expect(await session.ask('originalSymbol')).toContain('index is being built right now');
    index.child.kill('SIGKILL');
    await index.finish();
    // Its marker is still there, naming a process that is gone.
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(index.child.pid);
    await expectBackByItself(session);
    expect(await session.ask('originalSymbol')).toContain('function originalSymbol');
  } finally { await index.finish(); }
  await rebuild();
}, 120000);

it('an index retry recovers when deleting a dead rebuild marker is briefly refused', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  const markerPath = path.join(root, '.codegraph', 'rebuild.pid');
  const preload = `${holdFile()}.cjs`;
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const unlinkSync = fs.unlinkSync;
    let refused = false;
    fs.unlinkSync = (file) => {
      if (file === ${JSON.stringify(markerPath)} && !refused) {
        refused = true;
        console.error('Simulated rebuild marker sharing refusal');
        throw Object.assign(new Error('Simulated sharing refusal'), { code: 'EPERM' });
      }
      return unlinkSync(file);
    };
  `);
  const retry = async () => {
    const cmd = start(['index', '--quiet'], {}, [preload]);
    await once(cmd.child, 'close', { signal: AbortSignal.timeout(60000) });
    return cmd;
  };
  const index = await indexHeld();
  let marker: ReturnType<typeof readWriterLock>;
  try {
    marker = readWriterLock(root, 'rebuild.pid');
    expect(marker?.pid).toBe(index.child.pid);
    const refused = await retry();
    expect(refused.child.exitCode, refused.errors()).toBe(1);
    expect(refused.errors()).toContain('Another index rebuild is already in progress');
    expect(refused.errors()).not.toContain('Simulated rebuild marker sharing refusal');
    expect(readWriterLock(root, 'rebuild.pid')).toEqual(marker);
    expect(index.child.exitCode).toBeNull();
    expect(index.child.kill('SIGKILL')).toBe(true);
  } finally { await index.finish(); }
  expect(isProcessAlive(marker!.pid)).toBe(false);
  expect(readWriterLock(root, 'rebuild.pid')).toEqual(marker);
  fs.writeFileSync(path.join(root, 'after.ts'), 'export function afterKilledRebuild() {}\n');

  const retried = await retry();
  expect(retried.errors()).toContain('Simulated rebuild marker sharing refusal');
  expect(retried.child.exitCode, retried.errors()).toBe(0);
  expect(readWriterLock(root, 'rebuild.pid')).toBeNull();
  expect(indexOf(root)).toMatchObject({ state: 'complete', pending: 0, fileCount: 2 });
}, 150000);

it.each(['directory', 'database'])('an index rebuild leaves a replacement %s after a stale marker unlink refusal', async (target) => {
  const sandbox = path.dirname(holdFile());
  const incoming = path.join(sandbox, 'incoming');
  const retired = path.join(sandbox, 'retired');
  fs.mkdirSync(incoming);
  fs.writeFileSync(path.join(incoming, 'replacement.ts'), 'export function replacementSymbol() {}\n');
  const replacement = await CodeGraph.init(incoming);
  try { await replacement.indexAll(); }
  finally { replacement.close(); }

  const marker = getWriterPidPath(root, 'rebuild.pid');
  const directory = path.dirname(marker);
  const database = path.join(directory, 'codegraph.db');
  const incomingDir = path.dirname(getWriterPidPath(incoming));
  const incomingDb = path.join(incomingDir, 'codegraph.db');
  const expectedEntry = fs.statSync(incomingDb, { bigint: true });
  const originalEntry = fs.statSync(database, { bigint: true });
  expect(expectedEntry.ino).not.toBe(originalEntry.ino);
  const expectedBytes = fs.readFileSync(incomingDb);
  const stale = { pid: 2147483646, mode: 'rebuild', startedAt: 10 };
  expect(isProcessAlive(stale.pid)).toBe(false);
  fs.writeFileSync(marker, JSON.stringify(stale));

  const preload = path.join(sandbox, 'swap-index.cjs');
  const swap = { target, marker, directory, database, incomingDir, incomingDb, retired };
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const path = require('node:path');
    const { target, marker, directory, database, incomingDir, incomingDb, retired } = ${JSON.stringify(swap)};
    const unlinkSync = fs.unlinkSync;
    let refused = false;
    let swapped = false;
    fs.unlinkSync = (file) => {
      if (file === marker && !refused) {
        refused = true;
        throw Object.assign(new Error('Simulated sharing refusal'), { code: 'EPERM' });
      }
      unlinkSync(file);
      if (file !== marker + '.break' || !refused || swapped) return;
      swapped = true;
      if (target === 'directory') {
        fs.renameSync(directory, retired);
        fs.renameSync(incomingDir, directory);
      } else {
        fs.mkdirSync(retired);
        fs.renameSync(marker, path.join(retired, 'rebuild.pid'));
        fs.renameSync(database, path.join(retired, 'codegraph.db'));
        fs.renameSync(incomingDb, database);
      }
      // Windows can give a file renamed into a recently vacated path the old file's creation time.
      const installed = fs.statSync(database, { bigint: true });
      console.error('Swapped index after guard release, birthtime=' + installed.birthtimeNs);
    };
  `);

  const cmd = start(['index', '--quiet'], {}, [preload]);
  await once(cmd.child, 'close', { signal: AbortSignal.timeout(60000) });
  const installed = /Swapped index after guard release, birthtime=(\d+)/.exec(cmd.errors());
  expect(installed, cmd.errors()).not.toBeNull();
  expect(cmd.errors()).toContain('Another index rebuild is already in progress');
  expect(cmd.child.exitCode, cmd.errors()).toBe(1);
  expect(readWriterLock(root, 'rebuild.pid')).toBeNull();
  expect(JSON.parse(fs.readFileSync(path.join(retired, 'rebuild.pid'), 'utf8'))).toEqual(stale);
  const actualEntry = fs.statSync(database, { bigint: true });
  const installedBirthtime = BigInt(installed![1]!);
  const allowedBirthtimes = process.platform === 'win32' && target === 'database'
    ? [expectedEntry.birthtimeNs, originalEntry.birthtimeNs]
    : [expectedEntry.birthtimeNs];
  expect(allowedBirthtimes).toContain(installedBirthtime);
  expect([actualEntry.dev, actualEntry.ino, actualEntry.birthtimeNs])
    .toEqual([expectedEntry.dev, expectedEntry.ino, installedBirthtime]);
  expect(fs.readFileSync(database)).toEqual(expectedBytes);
}, 90000);

it('a launcher without a daemon that starts while `codegraph index` runs answers with the guidance, and serves once it is done', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  const index = await indexHeld();
  try {
    // It has no engine to wait with: each call makes one, once the rebuild is over.
    const session = await startDuringIndex({ CODEGRAPH_DAEMON_RETRY_MS: '0' }, [REFUSE_DAEMON_SPAWNS]);
    await expectWaiting(session, 'originalSymbol');
    await index.finish();
    expect(index.child.exitCode).toBe(0);
    expect(await session.ask('originalSymbol')).toContain('function originalSymbol');
    await expectBackByItself(session);
  } finally { await index.finish(); }
}, 120000);
it('of two direct-mode servers that start during one `codegraph index`, one writes and watches, both answer, and the other takes over', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  const index = await indexHeld();
  const sessions: Awaited<ReturnType<typeof startDuringIndex>>[] = [];
  try {
    for (let i = 0; i < 2; i++) sessions.push(await startDuringIndex({ CODEGRAPH_NO_DAEMON: '1' }));
    for (const { ask } of sessions) expect(await ask('originalSymbol')).toContain('index is being built right now');
  } finally { await index.finish(); }
  expect(index.child.exitCode).toBe(0);
  const count = (session: typeof sessions[number], line: string) => session.server.errors().split(line).length - 1;
  const both = (line: string) => count(sessions[0]!, line) + count(sessions[1]!, line);

  await until(() => readWriterLock(root)?.ready, 30000);
  for (const { ask } of sessions) expect(await ask('originalSymbol')).toContain('function originalSymbol');
  // Longer than the retry of the one that did not get the slot.
  await new Promise(r => setTimeout(r, 2500));
  const holder = sessions.find(s => s.server.child.pid === readWriterLock(root)?.pid)!;
  const reader = sessions.find(s => s !== holder)!;
  expect(holder).toBeDefined();
  expect(readWriterLock(root)?.mode).toBe('fallback'); // taken on the way back, not at the start
  expect([count(holder, 'File watcher active'), count(reader, 'File watcher active')]).toEqual([1, 0]);

  fs.writeFileSync(path.join(root, 'later.ts'), 'export function addedAfterRebuild() {}\n');
  await until(() => both('Auto-synced') > 0, 30000);
  await new Promise(r => setTimeout(r, 3000));
  expect([count(holder, 'Auto-synced'), count(reader, 'Auto-synced')]).toEqual([1, 0]);
  for (const { ask } of sessions) expect(await ask('addedAfterRebuild')).toContain('later.ts');
  expect(readWriterLock(root)?.pid).toBe(holder.server.child.pid);

  holder.server.child.stdin.end();
  await until(() => holder.server.child.exitCode !== null, 30000);
  await until(() => readWriterLock(root)?.pid === reader.server.child.pid && readWriterLock(root)?.ready, 30000);
  expect(readWriterLock(root)?.mode).toBe('fallback');
  expect(count(reader, 'File watcher active')).toBe(1);
  fs.writeFileSync(path.join(root, 'last.ts'), 'export function addedAfterTakeover() {}\n');
  await until(() => count(reader, 'Auto-synced') > 0, 30000);
  expect(await reader.ask('addedAfterTakeover')).toContain('last.ts');
}, 150000);

/** `root` as a git repository, with a linked worktree in it that borrows its index. */
function linkedWorktree(): string {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'ignore' });
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'first');
  const worktree = path.join(root, '.claude', 'worktrees', 'x');
  git('worktree', 'add', '-q', worktree);
  return worktree;
}

const OTHER_WORKTREE = 'come from a different git worktree';

it('a session in another git worktree is still told so after its server stepped aside for `codegraph index`', async () => {
  const worktree = linkedWorktree();
  const session = await startDuringIndex({ CODEGRAPH_NO_DAEMON: '1' }, [], { args: [], cwd: worktree });
  expect(await session.ask('originalSymbol')).toContain(OTHER_WORKTREE);
  const index = await indexHeld();
  try {
    await until(() => session.server.errors().includes('Stepped aside for the rebuild'), 30000);
  } finally { await index.finish(); }
  expect(index.child.exitCode).toBe(0);
  await until(() => readWriterLock(root)?.pid === session.server.child.pid && readWriterLock(root)?.ready, 30000);
  const answer = await session.ask('originalSymbol');
  expect(answer).toContain('function originalSymbol');
  expect(answer).toContain(OTHER_WORKTREE);
}, 120000);

it('a session in another git worktree that starts during `codegraph index` is told so once it is served', async () => {
  const worktree = linkedWorktree();
  const index = await indexHeld();
  let session: Awaited<ReturnType<typeof startDuringIndex>>;
  try {
    session = await startDuringIndex({ CODEGRAPH_NO_DAEMON: '1' }, [], { args: [], cwd: worktree });
    expect(await session.ask('originalSymbol')).toContain('index is being built right now');
  } finally { await index.finish(); }
  // Reopened by itself, before the next call.
  await until(() => readWriterLock(root)?.pid === session.server.child.pid && readWriterLock(root)?.ready, 30000);
  const answer = await session.ask('originalSymbol');
  expect(answer).toContain('function originalSymbol');
  expect(answer).toContain(OTHER_WORKTREE);
}, 120000);

function writeUnindexedProject(dir: string): void {
  for (let i = 0; i < 12; i++) {
    const next = (i + 1) % 12;
    fs.writeFileSync(path.join(dir, `m${i}.ts`),
      `import { step${next} } from './m${next}';\nexport function step${i}() { return step${next}(); }\n`);
  }
}

/** What a finished index holds, to compare one that was disturbed with one that was not. */
function indexOf(dir: string) {
  const cg = CodeGraph.openSync(dir);
  try {
    const { fileCount, nodeCount, edgeCount } = cg.getStats();
    return { state: cg.getIndexState(), pending: cg.getPendingReferenceCount(), fileCount, nodeCount, edgeCount };
  } finally { cg.close(); }
}

/**
 * The first index of a project, held halfway by the preload while `during`
 * runs. It must end as if nobody had been there: exit 0, the graph of an
 * undisturbed `init`, and no lock left behind.
 */
async function initHeldWhile(during: () => Promise<void>): Promise<void> {
  const env = { CODEGRAPH_PARALLEL_RESOLVE_MIN: '0' };
  const undisturbed = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-init-')));
  extraDirs.push(undisturbed);
  writeUnindexedProject(undisturbed);
  const alone = start(['init', '--yes'], env, [], undisturbed);
  await until(() => alone.child.exitCode !== null, 60000);
  expect(alone.child.exitCode, alone.output()).toBe(0);
  const whole = indexOf(undisturbed);
  expect(whole).toMatchObject({ state: 'complete', pending: 0, fileCount: 12 });

  const hold = holdFile();
  const init = start(['init', '--yes'], { ...env, CG_TEST_HOLD: hold }, [HOLD_INDEX]);
  try {
    await until(() => fs.existsSync(`${hold}.held`), 60000);
    await during();
    expect(init.child.exitCode).toBeNull();
  } finally {
    fs.writeFileSync(`${hold}.go`, '');
  }
  await until(() => init.child.exitCode !== null, 60000);
  expect(init.output()).not.toContain('database is locked');
  expect(init.child.exitCode, init.output()).toBe(0);
  expect(indexOf(root)).toEqual(whole);
  expect(readWriterLock(root, 'rebuild.pid')).toBeNull();
}

/** `root` with a dozen files that call each other, and no index. */
function withoutIndex(): void {
  fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
  fs.rmSync(path.join(root, 'app.ts'));
  writeUnindexedProject(root);
}

it.each([
  ['the shared daemon', {}],
  ['a direct-mode server', { CODEGRAPH_NO_DAEMON: '1' }],
])('a first `codegraph init` is not disturbed by %s that starts and is asked while it indexes', async (_name, serverEnv) => {
  withoutIndex();
  let session!: Awaited<ReturnType<typeof startDuringIndex>>;
  let told = '';
  await initHeldWhile(async () => {
    session = await startDuringIndex(serverEnv);
    told = await session.ask('step3');
  });
  expect(told).toContain('index is being built right now (`codegraph init` or `codegraph index`)');
  expect(told).not.toContain(INDEX_VERSION_WARNING_PREFIX);
  // The same session answers from the finished index.
  const end = Date.now() + 30000;
  for (;;) {
    const answer = await session.ask('step3');
    if (answer.includes('function step3')) break;
    if (Date.now() > end) throw new Error(`Never answered from the index: ${answer}`);
    await new Promise(r => setTimeout(r, 200));
  }
}, 150000);

async function initEndedBy(signal: 'SIGINT' | 'SIGKILL'): Promise<void> {
  withoutIndex();
  const hold = holdFile();
  const init = start(['init', '--yes'], { CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CG_TEST_HOLD: hold }, [HOLD_INDEX]);
  try {
    await until(() => fs.existsSync(`${hold}.held`), 60000);
    const session = await startDuringIndex({ CODEGRAPH_NO_DAEMON: '1' });
    expect(await session.ask('step3')).toContain('index is being built right now');
    init.child.kill(signal);
    fs.writeFileSync(`${hold}.go`, '');
    await until(() => init.child.exitCode !== null || init.child.signalCode !== null, 60000);
    expect(init.child.exitCode).not.toBe(0);
    await expectBackByItself(session);
    expect(await session.ask('step3')).toContain('function step3');
  } finally { fs.writeFileSync(`${hold}.go`, ''); }
  // The next full index clears what the dead one left.
  await rebuild();
  expect(indexOf(root)).toMatchObject({ state: 'complete', pending: 0, fileCount: 13 });
}

it('a first `codegraph init` that is killed leaves no server waiting for it', () => initEndedBy('SIGKILL'), 150000);

// On Windows kill('SIGINT') ends the process outright, as SIGKILL does: the case above.
it.runIf(process.platform !== 'win32')('a first `codegraph init` stopped with Ctrl-C leaves no server waiting for it', () => initEndedBy('SIGINT'), 150000);

it('a server already running in a folder with no index leaves its first `codegraph init` alone, and serves it afterward', async () => {
  withoutIndex();
  const server = start(['serve', '--mcp', '--path', root]);
  let id = 1;
  send(server, id, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, id);
  const ask = async (args: Record<string, unknown> = {}): Promise<string> => {
    send(server, ++id, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'step3', ...args } });
    const reply = await response(server, id, 30000);
    expectSuccessShaped(reply);
    return reply.result.content[0].text;
  };
  expect(await ask()).toContain('No CodeGraph project is loaded');
  const told: string[] = [];
  await initHeldWhile(async () => {
    told.push(await ask(), await ask({ projectPath: root }));
  });
  for (const answer of told) expect(answer).toContain('index is being built right now');
  const end = Date.now() + 30000;
  while (!(await ask()).includes('function step3')) {
    if (Date.now() > end) throw new Error('Never answered from the index');
    await new Promise(r => setTimeout(r, 200));
  }
}, 150000);

it('a first `codegraph init` that cannot get the project leaves no lock, and the next one builds the index', async () => {
  fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
  // This process stands in for a server that never steps aside.
  expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
  try {
    const refused = start(['init', '--yes'], { CODEGRAPH_REBUILD_WAIT_MS: '1000' });
    await until(() => refused.child.exitCode !== null, 30000);
    expect(refused.child.exitCode).toBe(1);
    expect(refused.output()).toContain('did not step aside for the rebuild within 1s');
    expect(readWriterLock(root, 'rebuild.pid')).toBeNull();
    expect(readWriterLock(root)?.pid).toBe(process.pid);
    expect(CodeGraph.isInitialized(root)).toBe(false);
  } finally { releaseWriterLock(root); }
  const next = start(['init', '--yes']);
  await until(() => next.child.exitCode !== null, 60000);
  expect(next.child.exitCode, next.output()).toBe(0);
  expect(indexOf(root)).toMatchObject({ state: 'complete', fileCount: 1 });
  expect(readWriterLock(root)).toBeNull();
}, 90000);

it.each([
  ['', [], ['?? .codegraph/.gitignore']],
  [' --local-only', ['--local-only'], []],
])('a first `codegraph init%s` killed before it starts to index leaves nothing for git but its own .gitignore', async (_name, flags, shown) => {
  fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const untracked = () => execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/).filter(l => l.includes('.codegraph'));
  // Held at its earliest: it has taken rebuild.pid and waits for this process's writer slot.
  expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
  const init = start(['init', '--yes', ...flags]);
  try {
    await until(() => init.output().includes('to step aside'), 60000);
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(init.child.pid);
    expect(untracked()).toEqual(shown);
    // A folder with no database is no project yet, to this check and so to servers and a second init.
    expect(CodeGraph.isInitialized(root)).toBe(false);
    init.child.kill('SIGKILL');
    await until(() => init.child.exitCode !== null || init.child.signalCode !== null);
    expect(fs.existsSync(path.join(root, '.codegraph', 'rebuild.pid'))).toBe(true);
    expect(untracked()).toEqual(shown);
  } finally { releaseWriterLock(root); }
  const next = start(['init', '--yes']);
  await until(() => next.child.exitCode !== null, 60000);
  expect(next.child.exitCode, next.output()).toBe(0);
  expect(indexOf(root)).toMatchObject({ state: 'complete', fileCount: 1 });
}, 120000);

it.each([
  ['index', ['sync']], ['index', ['sync', '--quiet']],
  ['init', ['sync']], ['init', ['sync', '--quiet']],
] as const)('a running `codegraph %s` is not disturbed by `codegraph %s`', async (command, sync) => {
  const syncDuring = async () => {
    const cmd = start([...sync]);
    await until(() => cmd.child.exitCode !== null, 60000);
    expect(cmd.child.exitCode, cmd.output() + cmd.errors()).toBe(0);
    if (sync.length === 1) expect(cmd.output()).toContain('is running in another process, so nothing was synced');
    else expect(cmd.output()).toBe('');
  };
  if (command === 'init') {
    withoutIndex();
    await initHeldWhile(syncDuring);
    return;
  }
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  await rebuild();
  const whole = indexOf(root);
  const index = await indexHeld();
  try { await syncDuring(); } finally { await index.finish(); }
  expect(index.child.exitCode).toBe(0);
  expect(indexOf(root)).toEqual(whole);
}, 120000);

/** Preload that has a command ask its questions although stdin is a pipe. */
const FAKE_TTY = path.resolve(__dirname, 'fixtures/fake-tty.cjs');

it.each([['init'], ['index']])('a call made while `codegraph %s` waits for an answer about ignored repositories gets the guidance', async (command) => {
  // All the code is in a nested repository the root ignores, so the index is empty.
  fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
  fs.rmSync(path.join(root, 'app.ts'));
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'inner.ts'), 'export function innerSymbol() { return 1; }\n');
  for (const dir of [root, nested]) execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(root, '.gitignore'), 'nested/\n');
  if (command === 'index') {
    const first = start(['init', '--yes']);
    await until(() => first.child.exitCode !== null, 60000);
    expect(first.child.exitCode, first.output()).toBe(0);
  }

  // The project stays taken: the answer may start a second index on the same open database.
  const asking = start([command], {}, [FAKE_TTY]);
  try {
    await until(() => asking.output().includes('Index it now?') || asking.child.exitCode !== null, 60000);
    expect(asking.child.exitCode, asking.output()).toBeNull();
    const session = await startDuringIndex({ CODEGRAPH_NO_DAEMON: '1' });
    expect(await session.ask('innerSymbol')).toContain('index is being built right now');
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(asking.child.pid);

    asking.child.stdin.write('y');
    await until(() => asking.output().includes('Done') || asking.child.exitCode !== null, 60000);
    asking.child.stdin.end(); // a pipe, unlike a terminal, keeps the process up while it is open
    await until(() => asking.child.exitCode !== null, 60000);
    expect(asking.child.exitCode, asking.output() + asking.errors()).toBe(0);
    await until(() => readWriterLock(root)?.pid === session.server.child.pid && readWriterLock(root)?.ready, 30000);
    expect(await session.ask('innerSymbol')).toContain('function innerSymbol');
  } finally {
    // In every outcome: nothing promises that the end of its input ends the question.
    if (asking.child.exitCode === null && asking.child.signalCode === null) asking.child.kill('SIGKILL');
    await until(() => asking.child.exitCode !== null || asking.child.signalCode !== null);
  }
}, 120000);
