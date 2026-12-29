import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeGraph } from '../src';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
const layout = 'layout/theme.liquid';
const template = 'templates/index.json';
const original = '{"sections":{"main":{"type":"hero"}}}\n';
const edited = '{"sections":{"main":{"type":"hero","settings":{"title":"Hello"}}}}\n';
const clean = { added: 0, modified: 0, removed: 0 };
const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('strict status in an untracked Shopify theme', () => {
  let root: string;

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function write(file: string, contents: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, contents);
  }

  function expectStatus(exitCode: number, pendingChanges: typeof clean): void {
    const run = spawnSync(process.execPath, [bin, 'status', root, '--strict', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1' },
    });
    expect(run.error).toBeUndefined();
    expect.soft(JSON.parse(run.stdout)).toMatchObject({ initialized: true, pendingChanges });
    expect.soft(run.status, run.stderr).toBe(exitCode);
  }

  function withDeniedLayout(check: () => void): void {
    const marker = path.join(root, layout);
    const directory = path.dirname(marker);
    const mode = fs.statSync(directory).mode & 0o777;
    fs.chmodSync(directory, 0);
    try {
      expect(() => fs.statSync(marker)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(git('ls-files', '--others', '--exclude-standard', '--', layout)).toBe('');
      check();
    } finally {
      fs.chmodSync(directory, mode);
    }
  }

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-untracked-theme-')));
    git('init', '-q');
    write('.gitignore', '.codegraph/\n');
    write(layout, "{% section 'hero' %}\n");
    write('sections/hero.liquid', '{% assign title = "Hero" %}{{ title }}\n');
    write(template, original);
    // The second marker keeps template classification definite when the
    // layout directory is inaccessible.
    write('config/settings_schema.json', '[]\n');
    expect(git('ls-files', '--cached')).toBe('');
    expect(git('ls-files', '--others', '--exclude-standard', '--', layout, template).trim().split('\n')).toEqual([layout, template]);
    const graph = CodeGraph.initSync(root);
    try {
      expect((await graph.indexAll()).success).toBe(true);
      expect(graph.getFile(layout)?.language).toBe('liquid');
      expect(graph.getFile(template)?.language).toBe('liquid');
    } finally {
      graph.close();
    }
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.runIf(canDenyAccess)('stays current during denied layout access and after access is restored', () => {
    expectStatus(0, clean);
    withDeniedLayout(() => expectStatus(0, clean));
    expectStatus(0, clean);
  });

  it.runIf(canDenyAccess)('counts the template edit during denied access and after access is restored', () => {
    write(template, edited);
    withDeniedLayout(() => expectStatus(1, { ...clean, modified: 1 }));
    expectStatus(1, { ...clean, modified: 1 });
  });

  it('counts a layout marker actually removed from an accessible directory', () => {
    fs.unlinkSync(path.join(root, layout));
    expectStatus(1, { ...clean, removed: 1 });
  });
});
