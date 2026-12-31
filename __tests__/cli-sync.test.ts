import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { getWriterPidPath } from '../src/mcp/writer-lock';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('codegraph sync reporting', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cli-sync-')));
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function original() { return target(); }\nexport function target() { return 1; }');
    const cg = CodeGraph.initSync(testDir);
    try {
      await cg.indexAll();
    } finally {
      cg.destroy();
    }
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function sync(quiet: boolean, nodeArgs: string[] = []) {
    return spawnSync(process.execPath, [...nodeArgs, BIN, 'sync', testDir, ...(quiet ? ['--quiet'] : [])], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1',
        CODEGRAPH_NO_PROMPT_HOOK: '1', CODEGRAPH_NO_DAEMON: '1',
        NODE_NO_WARNINGS: '1', NO_COLOR: '1',
      },
    });
  }

  it.each([false, true])('reports pending-reference recovery (quiet=%s)', (quiet) => {
    for (const resolvable of [true, false]) {
      const cg = CodeGraph.openSync(testDir);
      try {
        const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
        const caller = cg.searchNodes('original').find(r => r.node.name === 'original')!.node;
        const target = cg.searchNodes('target').find(r => r.node.name === 'target')!.node;
        queries.db.prepare("DELETE FROM edges WHERE source = ? AND target = ? AND kind = 'calls'")
          .run(caller.id, target.id);
        queries.insertUnresolvedRef({
          fromNodeId: caller.id, referenceName: resolvable ? 'target' : 'missingTarget',
          referenceKind: 'calls', line: 1, column: 37, filePath: 'index.ts', language: 'typescript',
        });
      } finally {
        cg.destroy();
      }
      const recovered = sync(quiet);
      expect(recovered.error).toBeUndefined();
      expect(recovered.status).toBe(0);
      if (quiet) expect(recovered.stdout + recovered.stderr).toBe('');
      else {
        expect(recovered.stdout).not.toContain('Already up to date');
        expect(recovered.stdout).toContain(`Resolved ${resolvable ? 1 : 0} pending references`);
        if (!resolvable) expect(recovered.stdout).toContain('1 unresolved');
      }
      const unchanged = sync(quiet);
      expect(unchanged.status).toBe(0);
      if (quiet) expect(unchanged.stdout + unchanged.stderr).toBe('');
      else expect(unchanged.stdout).toContain('Already up to date');
    }
  });

  it.each([false, true])('reports contention and recovers after release (quiet=%s)', (quiet) => {
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function changedUnderLock() { return 2; }');
    const lockPath = path.join(testDir, '.codegraph', 'codegraph.lock');
    fs.writeFileSync(lockPath, String(process.pid));

    const locked = sync(quiet);
    expect(locked.error).toBeUndefined();
    expect(locked.status).toBe(1);
    expect(locked.stdout + locked.stderr).not.toContain('Already up to date');
    if (quiet) {
      expect(locked.stdout + locked.stderr).toBe('');
    } else {
      expect(locked.stdout + locked.stderr).toMatch(/busy|lock/i);
      expect(locked.stdout + locked.stderr).toMatch(/retry/i);
    }
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(process.pid));
    const before = CodeGraph.openSync(testDir);
    try {
      expect(before.searchNodes('changedUnderLock')).toHaveLength(0);
    } finally {
      before.destroy();
    }

    fs.unlinkSync(lockPath);
    const unlocked = sync(quiet);
    expect(unlocked.error).toBeUndefined();
    expect(unlocked.status).toBe(0);
    const after = CodeGraph.openSync(testDir);
    try {
      expect(after.searchNodes('changedUnderLock')).toHaveLength(1);
    } finally {
      after.destroy();
    }

    const unchanged = sync(quiet);
    expect(unchanged.status).toBe(0);
    if (quiet) expect(unchanged.stdout + unchanged.stderr).toBe('');
    else expect(unchanged.stdout).toContain('Already up to date');
  });
  it.each([
    ['direct', false], ['direct', true], ['fallback', false], ['fallback', true],
  ] as const)('finishes after %s server catch-up (quiet=%s)', async (mode, quiet) => {
    const lock = path.join(testDir, '.codegraph', 'codegraph.lock');
    const held = lock + '.held';
    const refused = lock + '.refused';
    const preload = lock + '.cjs';
    // Pause the server just before its first catch-up releases the real
    // file lock. The CLI signals only if that exact acquisition fails;
    // an open-time SQLite error would leave no refusal marker.
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const { isMainThread } = require('node:worker_threads');
      if (isMainThread) {
        const { FileLock } = require(${JSON.stringify(path.resolve(__dirname, '../dist/utils.js'))});
        const lock = ${JSON.stringify(lock)};
        const held = ${JSON.stringify(held)};
        const refused = ${JSON.stringify(refused)};
        if (process.argv[2] === 'serve') {
          if (${mode === 'fallback'}) {
            // Route through the actual writing fallback without a daemon.
            require(${JSON.stringify(path.resolve(__dirname, '../dist/mcp/proxy.js'))})
              .connectWithHello = async () => 'unproven';
          }
          const release = FileLock.prototype.release;
          FileLock.prototype.release = function () {
            if (this.lockPath === lock && this.held && !fs.existsSync(held)) {
              fs.writeFileSync(held + '.tmp', fs.readFileSync(lock));
              fs.renameSync(held + '.tmp', held);
              const wait = new Int32Array(new SharedArrayBuffer(4));
              const deadline = Date.now() + 20_000;
              while (!fs.existsSync(refused) && Date.now() < deadline) {
                Atomics.wait(wait, 0, 0, 5);
              }
            }
            return release.call(this);
          };
        } else {
          const acquire = FileLock.prototype.acquire;
          FileLock.prototype.acquire = function () {
            try {
              return acquire.call(this);
            } catch (err) {
              if (this.lockPath === lock && !fs.existsSync(refused)) {
                fs.writeFileSync(refused, fs.readFileSync(lock));
              }
              throw err;
            }
          };
        }
      }
    `);

    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function caughtByServer() { return 2; }');
    const server = spawn(process.execPath, ['--require', preload, BIN, 'serve', '--mcp', '--no-watch', '--path', testDir], {
      env: {
        ...process.env,
        CODEGRAPH_NO_DAEMON: mode === 'direct' ? '1' : '0',
        CODEGRAPH_NO_RELAUNCH: '1', CODEGRAPH_WASM_RELAUNCHED: '1',
        CODEGRAPH_NO_WATCHDOG: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_TELEMETRY: '0',
      },
    });
    const stopped = once(server, 'close');
    let stderr = '';
    server.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    server.stdout.resume();
    server.stdin.on('error', () => { /* the server may fail to start */ });
    try {
      for (const message of [
        { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
        { method: 'notifications/initialized' },
        { id: 2, method: 'tools/call', params: { name: 'codegraph_status', arguments: {} } },
      ]) {
        server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
      }
      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(held) && server.exitCode === null && Date.now() < deadline) {
        await delay(10);
      }
      expect(fs.existsSync(held), stderr).toBe(true);
      expect(fs.readFileSync(held, 'utf8')).toBe(String(server.pid));
      expect(JSON.parse(fs.readFileSync(getWriterPidPath(testDir), 'utf8'))).toMatchObject({ pid: server.pid, mode });

      // The startup sync has already scanned the project, so only the CLI
      // can see this edit with live watching disabled.
      fs.writeFileSync(path.join(testDir, 'contended.ts'), 'export function addedDuringCatchUp() {}');
      const result = sync(quiet, ['--require', preload]);
      expect(result.error, result.stderr).toBeUndefined();
      expect(fs.existsSync(refused), result.stderr).toBe(true);
      expect(fs.readFileSync(refused, 'utf8')).toBe(String(server.pid));
      expect(result.status, result.stdout + result.stderr).toBe(0);
      if (quiet) expect(result.stdout + result.stderr).toBe('');
      else expect(result.stdout).toContain('Synced 1 changed files');

      fs.writeFileSync(path.join(testDir, 'idle.ts'), 'export function addedWhileIdle() {}');
      const idle = sync(quiet);
      expect(idle.status, idle.stdout + idle.stderr).toBe(0);
      if (quiet) expect(idle.stdout + idle.stderr).toBe('');
      else expect(idle.stdout).toContain('Synced 1 changed files');

      const reopened = CodeGraph.openSync(testDir);
      try {
        for (const symbol of ['caughtByServer', 'addedDuringCatchUp', 'addedWhileIdle']) {
          expect(reopened.searchNodes(symbol)).toHaveLength(1);
        }
      } finally {
        reopened.destroy();
      }
    } finally {
      // Release the barrier even if an assertion failed before the CLI ran.
      if (!fs.existsSync(refused)) fs.writeFileSync(refused, '');
      server.stdin.end();
      const kill = setTimeout(() => server.kill('SIGKILL'), 3000);
      try { await stopped; } finally { clearTimeout(kill); }
    }
  }, 45_000);
});
