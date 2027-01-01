import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChildProcessWithoutNullStreams, execFileSync, spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createInterface } from 'readline';
import { pathToFileURL } from 'url';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { getDaemonSocketPath } from '../src/mcp/daemon-paths';
import { stopDaemonAt } from '../src/mcp/daemon-registry';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('serve --path in a nested linked worktree', () => {
  let root: string;
  let worktree: string;
  const children: ChildProcessWithoutNullStreams[] = [];

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-serve-wt-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', '');
    git('config', 'commit.gpgsign', 'false');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'main.ts'), 'export function parentOnly() {}\n');
    fs.writeFileSync(path.join(root, '.gitignore'), '/wt/\n/sibling #2/\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    worktree = path.join(root, 'wt');
    git('worktree', 'add', '-q', '--detach', worktree);
    fs.writeFileSync(path.join(worktree, 'src', 'main.ts'), 'export function featureOnly() {}\n');
    const cg = CodeGraph.initSync(root);
    try { await cg.indexAll(); } finally { cg.close(); }
  });

  afterEach(async () => {
    await Promise.all(children.splice(0).map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }));
    await stopDaemonAt(root);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  async function launch(
    mode: 'direct' | 'proxy' | 'fallback',
    start: string,
    clientRoot: { rootUri?: string; workspaceFolders?: Array<{ uri: string; name: string }> } = {},
  ) {
    // Keep cwd in the parent so only --path can identify the nested checkout.
    const child = spawn(process.execPath, [
      ...WASM_RUNTIME_FLAGS, bin, 'serve', '--mcp', '--no-watch', '--path', start,
    ], {
      cwd: root,
      env: {
        ...process.env,
        CODEGRAPH_NO_DAEMON: mode === 'direct' ? '1' : '0',
        CODEGRAPH_MCP_LOG_ATTACH: '1',
      },
    });
    children.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    let id = 0;
    async function request(method: string, params: object) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      for (;;) {
        const line = await lines.next();
        if (line.done) throw new Error(`Server closed during ${method}: ${stderr}`);
        const reply = JSON.parse(line.value);
        if (reply.id !== id) continue;
        expect(reply.error).toBeUndefined();
        return reply.result;
      }
    }
    await request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' }, ...clientRoot,
    });
    return async (name = 'codegraph_search', projectPath?: string): Promise<string> => {
      const args = name === 'codegraph_search' ? { query: 'parentOnly', projectPath } : { projectPath };
      const result = await request('tools/call', { name, arguments: args });
      if (mode === 'proxy') {
        const { pid } = JSON.parse(fs.readFileSync(path.join(root, '.codegraph', 'daemon.pid'), 'utf8'));
        await expect.poll(() => stderr).toMatch(new RegExp(`Attached to shared daemon .*pid ${pid},`));
      }
      if (mode === 'fallback') {
        await expect.poll(() => stderr).toContain('serving this session in-process');
      }
      expect(result.isError).toBeFalsy();
      return result.content[0].text;
    };
  }

  it.each(['direct', 'proxy'] as const)('warns on the first %s answer unless the call overrides the path', async mode => {
    const call = await launch(mode, path.join('wt', 'src'));
    const answer = await call();
    expect(answer).toContain('parentOnly');
    expect(answer).toContain(`different git worktree (${root})`);
    expect(answer).toContain(`(${worktree})`);
    const override = await call('codegraph_search', root);
    expect(override).toContain('parentOnly');
    expect(override).not.toContain('different git worktree');
    expect(await call('codegraph_status')).toContain(`Index from: ${root}`);
  }, 30_000);

  it.each(['--path', 'linked rootUri', 'sibling workspaceFolders', 'parent rootUri'])(
    'uses %s for worktree warnings in the in-process fallback', async source => {
      let expected = worktree;
      let clientRoot = {};
      if (source === 'sibling workspaceFolders') {
        expected = path.join(root, 'sibling #2');
        execFileSync('git', ['worktree', 'add', '-q', '--detach', expected], { cwd: root, stdio: 'ignore' });
        clientRoot = { workspaceFolders: [{ name: 'sibling', uri: pathToFileURL(expected).href }] };
      } else if (source !== '--path') {
        if (source === 'parent rootUri') expected = root;
        clientRoot = { rootUri: pathToFileURL(expected).href };
      }
      const net = await import('net');
      const socketPath = getDaemonSocketPath(root);
      const server = net.createServer(socket => {
        socket.end(JSON.stringify({ codegraph: '0.0.0-mismatch', pid: process.pid, socketPath, protocol: 1 }) + '\n');
      });
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
      try {
        const call = await launch('fallback', worktree, clientRoot);
        const answer = await call();
        expect(answer).toContain('parentOnly');
        if (source === 'parent rootUri') {
          expect(answer).not.toContain('different git worktree');
          expect(await call('codegraph_search', worktree)).toContain(`(${worktree})`);
          return;
        }
        expect(answer).toContain(`different git worktree (${root})`);
        expect(answer).toContain(`(${expected})`);
        expect(await call('codegraph_status')).toContain(`Running in: ${expected}`);
        expect(await call('codegraph_search', root)).not.toContain('different git worktree');
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 30_000);

  it.each(['direct', 'proxy'] as const)('does not reuse the %s launch hint for an unindexed client root', async mode => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-empty-client-'));
    try {
      const call = await launch(mode, worktree, { rootUri: pathToFileURL(empty).href });
      const answer = await call();
      expect(answer).toContain('parentOnly');
      expect(answer).not.toContain('different git worktree');
      expect(await call('codegraph_status')).not.toContain(`Running in: ${worktree}`);
      expect(await call('codegraph_search', worktree)).toContain(`different git worktree (${root})`);
      expect(await call()).not.toContain('different git worktree');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 30_000);

  it('keeps the warning local to the client sharing the parent daemon', async () => {
    const ordinary = await launch('proxy', 'src');
    const first = await ordinary();
    expect(first).toContain('parentOnly');
    expect(first).not.toContain('different git worktree');
    const pidFile = path.join(root, '.codegraph', 'daemon.pid');
    const daemon = fs.readFileSync(pidFile, 'utf8');
    const nested = await launch('proxy', worktree);
    expect(await nested()).toContain(`different git worktree (${root})`);
    expect(await ordinary()).not.toContain('different git worktree');
    const overridden = await launch('proxy', worktree, { rootUri: pathToFileURL(root).href });
    expect(await overridden()).not.toContain('different git worktree');
    expect(await nested('codegraph_status')).toContain(`Running in: ${worktree}`);
    expect(fs.readFileSync(pidFile, 'utf8')).toBe(daemon);
  }, 30_000);
});
