/**
 * The CLI's worktree-mismatch notice follows `--path`, not the process cwd.
 *
 * `codegraph explore … --path <worktree B>` run from worktree A read B's index
 * but judged the mismatch from cwd (A), so it warned that the results came
 * from "a different git worktree" although B was exactly what was asked for.
 * Without `--path`, a worktree that borrows the main checkout's index must
 * still be warned (issue #155).
 *
 * Exercised end-to-end against the built binary, with real git worktrees.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const NOTICE = 'different git worktree';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'ignore'] });
}

function runCli(cwd: string, args: string[]): { stdout: string; code: number } {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: 'utf-8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, code: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', code: err.status ?? 1 };
  }
}

async function index(dir: string): Promise<void> {
  const cg = CodeGraph.initSync(dir);
  await cg.indexAll();
  cg.close();
}

describe('CLI worktree notice with --path', () => {
  let mainRepo: string; // worktree A, indexed
  let indexed: string; // worktree B, with its own index
  let borrowing: string; // worktree C, no index: resolves up to A's

  beforeEach(async () => {
    mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-wt-path-'));
    git(mainRepo, 'init', '-q');
    git(mainRepo, 'config', 'user.email', 'test@example.com');
    git(mainRepo, 'config', 'user.name', 'Test');
    git(mainRepo, 'config', 'commit.gpgsign', 'false');
    fs.mkdirSync(path.join(mainRepo, 'src'));
    fs.writeFileSync(path.join(mainRepo, 'src', 'a.ts'), 'export function shared() { return 1; }\n');
    git(mainRepo, 'add', '.');
    git(mainRepo, 'commit', '-q', '-m', 'init');

    indexed = path.join(mainRepo, 'wt-b');
    borrowing = path.join(mainRepo, 'wt-c');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feature-b', indexed);
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feature-c', borrowing);

    await index(mainRepo);
    await index(indexed);
  });

  afterEach(() => {
    for (const wt of [indexed, borrowing]) {
      try { git(mainRepo, 'worktree', 'remove', '--force', wt); } catch { /* best effort */ }
    }
    fs.rmSync(mainRepo, { recursive: true, force: true });
  });

  it('explore from worktree A with --path worktree B prints no notice', () => {
    const { stdout, code } = runCli(mainRepo, ['explore', 'shared', '--path', indexed, '--max-files', '1']);
    expect(code).toBe(0);
    expect(stdout).toContain('shared');
    expect(stdout).not.toContain(NOTICE);
  });

  it('node from worktree A with --path worktree B prints no notice', () => {
    const { stdout, code } = runCli(mainRepo, ['node', 'shared', '--path', indexed]);
    expect(code).toBe(0);
    expect(stdout).toContain('shared');
    expect(stdout).not.toContain(NOTICE);
  });

  it('explore without --path still warns when the worktree borrows another index', () => {
    const { stdout, code } = runCli(borrowing, ['explore', 'shared', '--max-files', '1']);
    expect(code).toBe(0);
    expect(stdout).toContain(NOTICE);
  });
});
