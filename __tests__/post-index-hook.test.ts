import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const cli = path.resolve(__dirname, '../dist/bin/codegraph.js');
const args = [...WASM_RUNTIME_FLAGS, cli];
const output = 'hook stdout sentinel';
interface RecordEntry {
  operation: string;
  root: string;
  database: string;
  functions: string[];
}

describe('post-index hook', { timeout: 60_000 }, () => {
  let temp: string;
  let root: string;
  let log: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-index-hook-')));
    root = path.join(temp, 'project with spaces');
    fs.mkdirSync(root);
    log = path.join(temp, 'events.jsonl');
    const hook = path.join(temp, 'read committed index.cjs');
    fs.writeFileSync(hook, `
      const fs = require('node:fs');
      const path = require('node:path');
      const { DatabaseSync } = require('node:sqlite');
      const [log, operation, root, database] = process.argv.slice(2);
      if (process.env.CODEGRAPH_POST_INDEX_HOOK) throw new Error('A nested sync would run the hook again');
      if (fs.existsSync(path.join(path.dirname(database), 'codegraph.lock'))) {
        throw new Error('Hook ran before the index writer released its lock');
      }
      const db = new DatabaseSync(database, { readOnly: true });
      const functions = db.prepare("SELECT name FROM nodes WHERE kind='function' ORDER BY name").all().map(n => n.name);
      db.close();
      fs.appendFileSync(log, JSON.stringify({ operation, root, database, functions }) + '\\n');
      console.log(${JSON.stringify(output)});
    `);
    env = {
      ...process.env, DO_NOT_TRACK: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1',
      CODEGRAPH_NO_PROMPT_HOOK: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WATCH_DEBOUNCE_MS: '100',
      NODE_NO_WARNINGS: '1', CODEGRAPH_DIR: '.codegraph-hook-test',
      CODEGRAPH_POST_INDEX_HOOK: JSON.stringify([process.execPath, hook, log]),
    };
    writeFunction('first');
  });

  afterEach(async () => {
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function writeFunction(name: string) {
    fs.writeFileSync(path.join(root, 'example.ts'), `export function ${name}() { return 1; }\n`);
  }

  function events(): RecordEntry[] {
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  }

  function run(...command: string[]) {
    const result = spawnSync(process.execPath, [...args, ...command], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
    expect(result.error).toBeUndefined();
    return result;
  }

  it('awaits hooks for init and manual sync with the committed database path', () => {
    const init = run('init', '--yes', '--local-only');
    expect(init.status, init.stderr).toBe(0);
    const database = path.join(root, '.codegraph-hook-test', 'codegraph.db');
    expect(events()).toEqual([{ operation: 'index', root, database, functions: ['first'] }]);

    writeFunction('second');
    const sync = run('sync');
    expect(sync.status, sync.stderr).toBe(0);
    expect(events().slice(1)).toEqual([{ operation: 'sync', root, database, functions: ['second'] }]);
  });

  it('leaves a committed index usable when the hook fails and retries on explicit unchanged sync', () => {
    const configured = env.CODEGRAPH_POST_INDEX_HOOK;
    env.CODEGRAPH_POST_INDEX_HOOK = JSON.stringify([process.execPath, '-e', 'process.exit(23)']);
    const init = run('init', '--yes', '--local-only');
    expect(init.status, init.stderr).toBe(0);
    expect(init.stderr).toMatch(/post-index hook failed.*23/i);
    expect(events()).toEqual([]);

    env.CODEGRAPH_POST_INDEX_HOOK = configured;
    const sync = run('sync');
    expect(sync.status, sync.stderr).toBe(0);
    expect(events()).toEqual([{
      operation: 'sync', root, database: path.join(root, '.codegraph-hook-test', 'codegraph.db'), functions: ['first'],
    }]);
  });

  it('does not announce an unsuccessful sync or run an unconfigured hook', () => {
    const configured = env.CODEGRAPH_POST_INDEX_HOOK;
    delete env.CODEGRAPH_POST_INDEX_HOOK;
    const init = run('init', '--yes', '--local-only');
    expect(init.status, init.stderr).toBe(0);
    expect(events()).toEqual([]);

    env.CODEGRAPH_POST_INDEX_HOOK = configured;
    writeFunction('changed');
    fs.writeFileSync(path.join(root, '.codegraph-hook-test', 'codegraph.lock'), String(process.pid));
    expect(run('sync', '--quiet').status).toBe(1);
    expect(events()).toEqual([]);
  });

  it('notifies on a watched edit without writing hook output into the MCP protocol', async () => {
    const init = run('init', '--yes', '--local-only');
    expect(init.status, init.stderr).toBe(0);
    const server = spawn(process.execPath, [...args, 'serve', '--mcp', '--path', root], { cwd: temp, env });
    const closed = once(server, 'close');
    let stdout = '', stderr = '';
    server.stdout.on('data', data => { stdout += data; });
    server.stderr.on('data', data => { stderr += data; });
    const send = (message: object) => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const messages = () => stdout.split('\n').slice(0, -1).map(line => JSON.parse(line));
    const waitForReply = (id: number) => vi.waitFor(() => {
      const reply = messages().find(msg => msg.id === id);
      expect(reply?.result, stderr).toBeDefined();
      expect(reply.result.isError).not.toBe(true);
    }, { timeout: 15_000, interval: 50 });
    try {
      send({ id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
      } });
      await waitForReply(1);
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/call', params: { name: 'codegraph_explore', arguments: { query: 'first' } } });
      await waitForReply(2);
      writeFunction('fromWatcher');
      await vi.waitFor(() => {
        expect(events(), stderr).toContainEqual({
          operation: 'sync', root, database: path.join(root, '.codegraph-hook-test', 'codegraph.db'), functions: ['fromWatcher'],
        });
      }, { timeout: 20_000, interval: 50 });
      send({ id: 3, method: 'tools/list' });
      await waitForReply(3);
      expect(stdout).not.toContain(output);
      expect(messages().every(message => message.jsonrpc === '2.0')).toBe(true);
    } finally {
      server.kill();
      await closed;
    }
  });
});
