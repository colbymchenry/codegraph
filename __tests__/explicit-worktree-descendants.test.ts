import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ChildProcessWithoutNullStreams, execFileSync, spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createInterface } from 'readline';
import { ToolHandler } from '../src/mcp/tools';
import { resolveSessionProject } from '../src/mcp/session';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { stopDaemonAt } from '../src/mcp/daemon-registry';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('serve --path pointing below a worktree directory', { timeout: 30_000 }, () => {
  let root: string;
  let worktree: string;
  let child: ChildProcessWithoutNullStreams;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wt-path-')));
    worktree = path.join(root, 'wt');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', '');
    git('config', 'commit.gpgsign', 'false');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'main.ts'), 'export function parentOnly() {}\n');
    fs.writeFileSync(path.join(root, '.gitignore'), '/wt/\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    git('worktree', 'add', '-q', '--detach', worktree);
    fs.writeFileSync(path.join(worktree, 'src', 'main.ts'), 'export function featureOnly() {}\n');
    const cg = CodeGraph.initSync(root);
    try { await cg.indexAll(); } finally { cg.close(); }
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    await stopDaemonAt(root);
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  async function launch(mode: 'direct' | 'proxy', start: string) {
    // Keep cwd in the indexed parent. Only the explicit path identifies the worktree.
    child = spawn(process.execPath, [
      ...WASM_RUNTIME_FLAGS, bin, 'serve', '--mcp', '--no-watch', '--path', start,
    ], {
      cwd: root,
      env: { ...process.env, CODEGRAPH_NO_DAEMON: mode === 'direct' ? '1' : '0', CODEGRAPH_MCP_LOG_ATTACH: '1' },
    });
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
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    return async (name = 'codegraph_search', projectPath?: string): Promise<string> => {
      const args = name === 'codegraph_search' ? { query: 'parentOnly', projectPath } : {};
      const result = await request('tools/call', { name, arguments: args });
      if (mode === 'proxy') {
        const { pid } = JSON.parse(fs.readFileSync(path.join(root, '.codegraph', 'daemon.pid'), 'utf8'));
        await expect.poll(() => stderr).toMatch(new RegExp(`Attached to shared daemon .*pid ${pid},`));
      }
      expect(result.isError).toBeFalsy();
      return result.content[0].text;
    };
  }

  it.each(['src/main.ts', 'src/missing/tail'])('resolves %s once for the session warning', descendant => {
    const start = path.join(worktree, descendant);
    const session = resolveSessionProject(undefined, start);
    expect(session.indexed).toBe(true);
    expect(session.explicitPath).toBe(start);
    expect(session.worktreeStart).toBe(path.join(worktree, 'src'));
  });

  it.runIf(process.platform !== 'win32')('checks the current link target when a new session shares a handler', async () => {
    const link = path.join(worktree, 'current');
    const cg = CodeGraph.openSync(root);
    try {
      const handler = new ToolHandler(cg);
      const search = async (tail: string) => {
        const { worktreeStart } = resolveSessionProject(undefined, path.join(link, tail));
        const result = await handler.execute('codegraph_search', { query: 'parentOnly' }, undefined, undefined, { worktreeStart });
        expect(result.content[0].text).toContain('**parentOnly** (function)');
        return result.content[0].text;
      };
      fs.symlinkSync(path.join(root, 'src'), link, 'dir');
      expect(await search('missing')).not.toContain('different git worktree');
      fs.unlinkSync(link);
      fs.symlinkSync(path.join(worktree, 'src'), link, 'dir');
      expect(await search('other')).toContain('different git worktree');
      expect(await search('main.ts')).toContain('different git worktree');
    } finally {
      fs.rmSync(link, { force: true });
      cg.close();
    }
  });

  it.runIf(process.platform !== 'win32')('follows links before moving up a directory inside a link target', () => {
    fs.symlinkSync('wt/src', path.join(root, 'to-worktree'), 'dir');
    fs.symlinkSync('to-worktree/../src', path.join(root, 'via-worktree'), 'dir');
    fs.symlinkSync('../src', path.join(worktree, 'to-parent'), 'dir');
    fs.symlinkSync('to-parent/../src', path.join(worktree, 'via-parent'), 'dir');
    for (const tail of ['', 'main.ts', 'missing']) {
      const into = resolveSessionProject(undefined, path.join(root, 'via-worktree', tail));
      const out = resolveSessionProject(undefined, path.join(worktree, 'via-parent', tail));
      expect(into.worktreeStart).toBe(path.join(worktree, 'src'));
      expect(out.worktreeStart).toBe(path.join(root, 'src'));
    }
  });

  describe.each(['direct', 'proxy'] as const)('%s', mode => {
    it.each(['src/main.ts', 'src/not-created/yet'])('warns when --path names wt/%s', async descendant => {
      const call = await launch(mode, path.join('wt', descendant));
      const answer = await call();
      expect(answer).toContain('**parentOnly** (function)');
      expect(answer).toContain(`different git worktree (${root})`);
      expect(answer).toContain(`(${worktree})`);
      expect(await call('codegraph_search', root)).not.toContain('different git worktree');
      const status = await call('codegraph_status');
      expect(status).toContain(`Running in: ${worktree}`);
      expect(status).toContain(`Index from: ${root}`);
    });

    it('stays quiet for a missing path in the parent checkout', async () => {
      const call = await launch(mode, 'src/not-created/yet');
      const answer = await call();
      expect(answer).toContain('**parentOnly** (function)');
      expect(answer).not.toContain('different git worktree');
    });
  });

  it.runIf(process.platform !== 'win32')('does not walk past a dangling symlink', async () => {
    const link = path.join(worktree, 'broken');
    fs.symlinkSync(path.join(root, 'absent'), link, 'dir');
    const call = await launch('direct', path.join(link, 'child'));
    const answer = await call();
    expect(answer).toContain('**parentOnly** (function)');
    expect(answer).not.toContain('different git worktree');
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('does not walk past a permission error', async () => {
    const locked = path.join(worktree, 'locked');
    fs.mkdirSync(locked, { mode: 0 });
    try {
      const call = await launch('direct', path.join(locked, 'child'));
      const answer = await call();
      expect(answer).toContain('**parentOnly** (function)');
      expect(answer).not.toContain('different git worktree');
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });
});
