import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { installGitSyncHook } from '../src/sync/git-hooks';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
const preload = path.join(__dirname, 'fixtures/uninit-target-barriers.cjs');
const barrierNames = ['before-stat', 'removed', 'missing'];
let root: string;
let parent: string;
let child: string;
let barriers: string;
let indexDir: string;
let processes: ReturnType<typeof start>[];

function db(project: string) {
  return path.join(project, indexDir, 'codegraph.db');
}

function start(cwd: string, args: string[], options: {
  mode?: 'stat' | 'remove' | 'permission';
  target?: string;
  wsl?: boolean;
} = {}) {
  const { mode, target, wsl } = options;
  const cli: ChildProcessWithoutNullStreams = spawn(process.execPath, [
    ...WASM_RUNTIME_FLAGS, ...(mode || wsl ? ['--require', preload] : []), bin, ...args,
  ], {
    cwd,
    env: {
      ...process.env, CODEGRAPH_DIR: wsl ? undefined : indexDir, CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1',
      GIT_CEILING_DIRECTORIES: root,
      UNINIT_TEST_MODE: mode, UNINIT_TEST_DB: target, UNINIT_TEST_BARRIER: barriers,
      UNINIT_TEST_WSL_ROOT: wsl ? parent : undefined,
    },
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  let spawnError: Error | undefined;
  cli.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  cli.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  cli.stdin.on('error', () => {});
  cli.on('error', err => { spawnError = err; });
  let done = false;
  cli.once('close', () => { done = true; });
  const output = () => stdout + stderr;
  const run = { cli, output, stdout: () => stdout, done: () => done, spawnError: () => spawnError };
  processes.push(run);
  return run;
}

async function waitFor(predicate: () => boolean, description: string, run?: ReturnType<typeof start>) {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (run?.done() || Date.now() >= deadline) {
      throw new Error(`Did not reach ${description}\n${run?.output() ?? ''}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function finish(run: ReturnType<typeof start>) {
  await waitFor(run.done, 'process exit');
  if (run.spawnError()) throw run.spawnError();
  return { status: run.cli.exitCode, out: run.output(), stdout: run.stdout() };
}

function release(label: string) {
  fs.writeFileSync(path.join(barriers, `release-${label}`), '');
}

async function at(label: string, run: ReturnType<typeof start>) {
  await waitFor(() => fs.existsSync(path.join(barriers, label)), label, run);
}

async function init(project: string, symbol: string) {
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'app.py'), `def ${symbol}():\n    return 1\n`);
  const result = await finish(start(project, ['init', '--yes']));
  expect(result.status, result.out).toBe(0);
  fs.writeFileSync(path.join(project, indexDir, 'sentinel'), symbol);
}

async function query(project: string, symbol: string) {
  const result = await finish(start(project, ['query', symbol, '--json']));
  expect(result.status, result.out).toBe(0);
  const rows = JSON.parse(result.stdout) as { node: { name: string } }[];
  expect(rows.some(row => row.node.name === symbol)).toBe(true);
  return rows;
}

async function parentSnapshot() {
  const file = db(parent);
  const rows = await query(parent, 'parentSymbol');
  const sqlite = new DatabaseSync(file, { readOnly: true });
  let schema;
  try {
    schema = sqlite.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all();
  } finally {
    sqlite.close();
  }
  return {
    rows, schema, bytes: fs.readFileSync(file), modified: fs.statSync(file).mtimeMs,
    sentinel: fs.readFileSync(path.join(parent, indexDir, 'sentinel'), 'utf8'),
  };
}

async function expectRefused(run: ReturnType<typeof start>, before: Awaited<ReturnType<typeof parentSnapshot>>) {
  const result = await finish(run);
  expect(fs.existsSync(db(parent)), result.out).toBe(true);
  expect(result.status, result.out).toBe(1);
  expect(instructions(result.out), result.out).toMatch(/retry/i);
  expect(await parentSnapshot()).toEqual(before);
}

// Ignore the echoed fixture path when checking the CLI's instructions.
function instructions(output: string) {
  const normalizedRoot = root.replaceAll('\\', '/');
  const escapedRoot = normalizedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return output.replaceAll('\\', '/').replace(new RegExp(escapedRoot, process.platform === 'win32' ? 'gi' : 'g'), '<project>');
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-uninit-retry-target-')));
  parent = path.join(root, 'parent');
  child = path.join(parent, 'child');
  barriers = path.join(root, 'barriers');
  fs.mkdirSync(barriers);
  indexDir = '.codegraph';
  processes = [];
});

afterEach(async () => {
  for (const label of barrierNames) release(label);
  for (const { cli } of processes) cli.stdin.end();
  try {
    await waitFor(() => processes.every(run => run.done()), 'child cleanup');
  } catch {
    for (const run of processes) {
      if (!run.done()) run.cli.kill('SIGKILL');
    }
    await waitFor(() => processes.every(run => run.done()), 'terminated child cleanup');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 35_000);

it.each(['active', 'finished'] as const)('refuses to select the parent when a child rebuild is %s', async state => {
  await init(parent, 'parentSymbol');
  await init(child, 'childSymbol');
  const before = await parentSnapshot();
  const target = db(child);
  const uninit = start(child, ['uninit', '--force'], { mode: 'stat', target });
  await at('before-stat', uninit);
  const rebuild = start(child, ['index', '--quiet'], { mode: 'remove', target });
  await at('removed', rebuild);
  expect(fs.existsSync(target)).toBe(false);
  release('before-stat');
  await at('missing', uninit);
  if (state === 'finished') {
    release('removed');
    const result = await finish(rebuild);
    expect(result.status, result.out).toBe(0);
    for (const name of ['rebuild.pid', 'writer.pid', 'codegraph.lock']) {
      expect(fs.existsSync(path.join(child, indexDir, name))).toBe(false);
    }
  }
  release('missing');
  await expectRefused(uninit, before);
  release('removed');
  const result = await finish(rebuild);
  expect(result.status, result.out).toBe(0);
  await query(child, 'childSymbol');
}, 60_000);

it('refuses a stale missing result without a build lease in a grandchild at an explicit path', async () => {
  indexDir = '.codegraph-alternate';
  child = path.join(child, 'grandchild');
  await init(parent, 'parentSymbol');
  await init(child, 'childSymbol');
  const before = await parentSnapshot();
  const target = db(child);
  const saved = path.join(root, 'saved.db');
  const uninit = start(root, ['uninit', child, '--force'], { mode: 'stat', target });
  await at('before-stat', uninit);
  fs.renameSync(target, saved);
  release('before-stat');
  await at('missing', uninit);
  fs.renameSync(saved, target);
  release('missing');
  await expectRefused(uninit, before);
  await query(child, 'childSymbol');
}, 60_000);

it('refuses when an intermediate database cannot be inspected and leaves the parent hook intact', async () => {
  await init(parent, 'parentSymbol');
  await init(child, 'childSymbol');
  execFileSync('git', ['init', '--quiet'], { cwd: parent, timeout: 5_000 });
  const hook = installGitSyncHook(parent, ['post-commit']);
  expect(hook.installed).toEqual(['post-commit']);
  const hookFile = path.join(hook.hooksDir!, 'post-commit');
  const hookBefore = fs.readFileSync(hookFile);
  const before = await parentSnapshot();
  await expectRefused(start(child, ['uninit', '--force'], { mode: 'permission', target: db(child) }), before);
  expect(fs.readFileSync(hookFile)).toEqual(hookBefore);
  await query(child, 'childSymbol');
}, 60_000);

it.skipIf(process.platform === 'win32')('gives retry advice only once when a path contains a newline', async () => {
  child = path.join(parent, 'child\nfolder');
  await init(parent, 'parentSymbol');
  fs.mkdirSync(child);
  const before = await parentSnapshot();
  const uninit = start(child, ['uninit']);
  await waitFor(() => uninit.stdout().includes('Continue?'), 'confirmation prompt', uninit);
  fs.mkdirSync(path.join(child, indexDir));
  fs.writeFileSync(path.join(child, indexDir, 'rebuild.pid'), String(process.pid));
  uninit.cli.stdin.end('y\n');
  const result = await finish(uninit);
  expect(result.status, result.out).toBe(1);
  expect(instructions(result.out), result.out).toMatch(/retry when it finishes/i);
  expect(instructions(result.out).match(/\bretry\b/gi), result.out).toHaveLength(1);
  expect(await parentSnapshot()).toEqual(before);
}, 60_000);

it('rechecks build markers after the prompt and still permits selecting the parent explicitly', async () => {
  await init(parent, 'parentSymbol');
  fs.mkdirSync(child);
  const before = await parentSnapshot();
  const uninit = start(child, ['uninit']);
  await waitFor(() => uninit.stdout().includes('Continue?'), 'confirmation prompt', uninit);
  await init(child, 'childSymbol');
  const rebuild = start(child, ['index', '--quiet'], { mode: 'remove', target: db(child) });
  await at('removed', rebuild);
  uninit.cli.stdin.end('y\n');
  await expectRefused(uninit, before);
  const explicit = await finish(start(root, ['uninit', parent, '--force']));
  expect(explicit.status, explicit.out).toBe(0);
  expect(fs.existsSync(db(parent))).toBe(false);
  release('removed');
  const rebuilt = await finish(rebuild);
  expect(rebuilt.status, rebuilt.out).toBe(0);
  await query(child, 'childSymbol');
}, 60_000);

it.each(['n', 'y'])('keeps the replacement index when the user answers %s after a rebuild', async answer => {
  await init(parent, 'parentSymbol');
  await init(child, 'childSymbol');
  const before = await parentSnapshot();
  const uninit = start(child, ['uninit']);
  await waitFor(() => uninit.stdout().includes('Continue?'), 'confirmation prompt', uninit);
  const rebuild = await finish(start(child, ['index', '--quiet']));
  expect(rebuild.status, rebuild.out).toBe(0);
  uninit.cli.stdin.end(`${answer}\n`);
  if (answer === 'y') {
    await expectRefused(uninit, before);
  } else {
    const result = await finish(uninit);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('Cancelled');
    expect(await parentSnapshot()).toEqual(before);
  }
  expect(fs.readFileSync(path.join(child, indexDir, 'sentinel'), 'utf8')).toBe('childSymbol');
  await query(child, 'childSymbol');
}, 60_000);

it('removes only the nearest indexed child after confirmation', async () => {
  await init(parent, 'parentSymbol');
  await init(child, 'childSymbol');
  const before = await parentSnapshot();
  const uninit = start(child, ['uninit']);
  await waitFor(() => uninit.stdout().includes('Continue?'), 'confirmation prompt', uninit);
  uninit.cli.stdin.end('y\n');
  const result = await finish(uninit);
  expect(result.status, result.out).toBe(0);
  expect(fs.existsSync(path.join(child, indexDir))).toBe(false);
  expect(await parentSnapshot()).toEqual(before);
}, 60_000);

it.each(['ordinary subdirectory', 'lessons only', 'empty database', 'unrelated SQLite database', 'non-SQLite database'])(
  'preserves ancestor fallback with %s', async contents => {
    await init(parent, 'parentSymbol');
    const index = path.join(child, indexDir);
    const ordinary = contents === 'ordinary subdirectory';
    fs.mkdirSync(ordinary ? child : index, { recursive: true });
    const sentinel = path.join(child, 'sentinel');
    fs.writeFileSync(sentinel, 'keep');
    if (contents === 'lessons only') fs.writeFileSync(path.join(index, 'lessons.db'), 'lessons');
    if (contents === 'empty database') fs.writeFileSync(db(child), '');
    if (contents === 'unrelated SQLite database') {
      const sqlite = new DatabaseSync(db(child));
      try { sqlite.exec('CREATE TABLE unrelated (id INTEGER)'); } finally { sqlite.close(); }
    }
    if (contents === 'non-SQLite database') fs.writeFileSync(db(child), 'plain text'.repeat(100));

    const uninit = ordinary ? start(child, ['uninit', '--force']) : start(root, ['uninit', child, '--force']);
    const result = await finish(uninit);
    expect(result.status, result.out).toBe(0);
    expect(fs.existsSync(db(parent))).toBe(false);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
    if (contents.includes('database')) expect(fs.existsSync(db(child))).toBe(true);
    if (contents === 'lessons only') expect(fs.readFileSync(path.join(index, 'lessons.db'), 'utf8')).toBe('lessons');
  }, 45_000,
);

it('reports no index when no candidate has an engine database', async () => {
  indexDir = `.codegraph-${path.basename(root)}`;
  const index = path.join(child, indexDir);
  fs.mkdirSync(index, { recursive: true });
  const lessons = path.join(index, 'lessons.db');
  fs.writeFileSync(lessons, 'lessons');
  const result = await finish(start(child, ['uninit', '--force']));
  expect(result.status, result.out).toBe(0);
  expect(result.out).toContain('not initialized');
  expect(fs.readFileSync(lessons, 'utf8')).toBe('lessons');
});

it.runIf(process.platform !== 'win32')('checks a descendant rebuild marker without opening a named pipe', async () => {
  await init(parent, 'parentSymbol');
  const index = path.join(child, indexDir);
  fs.mkdirSync(index, { recursive: true });
  const marker = path.join(index, 'rebuild.pid');
  execFileSync('mkfifo', [marker], { timeout: 5_000 });
  const before = await parentSnapshot();
  await expectRefused(start(child, ['uninit', '--force']), before);
  expect(fs.lstatSync(marker).isFIFO()).toBe(true);
}, 45_000);

it('detects the legacy WSL rebuild gap and still prefers a present WSL index', async () => {
  await init(parent, 'parentSymbol');
  await init(child, 'legacySymbol');
  const before = await parentSnapshot();
  const legacyDb = db(child);
  const rebuild = start(child, ['index', '--quiet'], { mode: 'remove', target: legacyDb });
  await at('removed', rebuild);
  await expectRefused(start(child, ['uninit', '--force'], { wsl: true }), before);
  release('removed');
  const rebuilt = await finish(rebuild);
  expect(rebuilt.status, rebuilt.out).toBe(0);

  indexDir = '.codegraph-wsl';
  await init(child, 'wslSymbol');
  const result = await finish(start(child, ['uninit', '--force'], { wsl: true }));
  expect(result.status, result.out).toBe(0);
  expect(fs.existsSync(db(child))).toBe(false);
  indexDir = '.codegraph';
  expect(await parentSnapshot()).toEqual(before);
  expect(fs.existsSync(legacyDb)).toBe(true);
  await query(child, 'legacySymbol');
}, 60_000);

function linkDirectory(target: string, link: string) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

async function promptLinkedRemoval() {
  await init(parent, 'parentSymbol');
  fs.mkdirSync(child);
  const alias = path.join(root, 'alias');
  const indexLink = path.join(child, indexDir);
  linkDirectory(path.join(parent, indexDir), indexLink);
  linkDirectory(child, alias);
  const before = await parentSnapshot();

  const uninit = start(root, ['uninit', alias]);
  await waitFor(() => uninit.stdout().includes('Continue?'), 'confirmation prompt', uninit);
  return { alias, before, indexLink, uninit };
}

it.each(['project alias', 'index link'])('refuses removal when the %s changes during confirmation', async changed => {
  const { alias, indexLink, before, uninit } = await promptLinkedRemoval();
  const link = changed === 'project alias' ? alias : indexLink;
  const target = changed === 'project alias' ? parent : path.join(parent, indexDir);
  fs.renameSync(link, `${link}-original`);
  linkDirectory(target, link);

  uninit.cli.stdin.end('y\n');
  await expectRefused(uninit, before);
  expect(fs.lstatSync(indexLink).isSymbolicLink()).toBe(true);
}, 60_000);

it('only unlinks an unchanged index link reached through a project alias', async () => {
  const { indexLink, before, uninit } = await promptLinkedRemoval();
  uninit.cli.stdin.end('y\n');
  const result = await finish(uninit);
  expect(result.status, result.out).toBe(0);
  expect(fs.lstatSync(indexLink, { throwIfNoEntry: false })).toBeUndefined();
  expect(await parentSnapshot()).toEqual(before);
}, 60_000);
