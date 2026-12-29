import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const BIN = process.env.CODEGRAPH_TEST_STATUS_BIN ?? path.resolve(__dirname, '../dist/bin/codegraph.js');
const TEMPLATE = 'templates/index.json';
const MARKER = 'layout/theme.liquid';
const ORIGINAL = '{"sections":{"main":{"type":"hero"}}}\n';
const EDITED = '{"sections":{"main":{"type":"hero","settings":{"title":"Welcome"}}}}\n';
const CLEAN = { added: 0, modified: 0, removed: 0 };
const DENIAL_OBSERVED = 'fixture denied access to the Shopify marker';

// Mode bits cannot deny the owner on Windows or a process running as root.
const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('strict status when a Shopify theme marker cannot be read', () => {
  let root: string;

  function write(relative: string, text: string): void {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  }

  function commit(): void {
    git('add', '-A');
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^GIT_(AUTHOR|COMMITTER)_(EMAIL|NAME)$/i.test(key)) delete env[key];
    }
    execFileSync('git', ['-c', 'user.email=', 'commit', '-qm', 'fixture'], {
      cwd: root,
      env: { ...env, GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture' },
      stdio: 'pipe',
    });
  }

  function expectStatus(pending: typeof CLEAN, preload?: string): void {
    const cli = spawnSync(process.execPath, [
      ...WASM_RUNTIME_FLAGS,
      ...(preload ? ['--require', preload] : []),
      BIN, 'status', '--strict', '--json',
    ], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1' },
      timeout: 20_000,
    });
    expect(cli.error).toBeUndefined();
    const changed = pending.added + pending.modified + pending.removed > 0;
    if (preload && changed) expect(cli.stderr).toContain(DENIAL_OBSERVED);
    const json = JSON.parse(cli.stdout);
    expect(json.index.state).toBe('complete');
    expect(json.unparsedLanguages).toEqual([]);
    expect({ pendingChanges: json.pendingChanges, exit: cli.status })
      .toEqual({ pendingChanges: pending, exit: changed ? 1 : 0 });
  }

  function withDeniedMarker(check: () => void): void {
    const marker = path.join(root, MARKER);
    const layout = path.dirname(marker);
    const mode = fs.statSync(layout).mode & 0o777;
    fs.chmodSync(layout, 0);
    try {
      expect(() => fs.statSync(marker)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      check();
    } finally {
      fs.chmodSync(layout, mode);
    }
  }

  function writeDenialPreload(): string {
    // The preload runs only in the status child, after the real index exists.
    const relative = '.codegraph/deny-theme-marker.cjs';
    write(relative, `
      const fs = require('node:fs');
      const marker = ${JSON.stringify(path.join(root, MARKER))};
      const { existsSync, statSync } = fs;
      let reported = false;
      function denied(file) {
        if (file !== marker) return false;
        if (!reported) process.stderr.write(${JSON.stringify(DENIAL_OBSERVED + '\n')});
        reported = true;
        return true;
      }
      fs.existsSync = (file) => !denied(file) && existsSync(file);
      fs.statSync = (file, ...args) => {
        if (denied(file)) throw Object.assign(new Error('Theme marker stat denied'), { code: 'EACCES' });
        return statSync(file, ...args);
      };
    `);
    return path.join(root, relative);
  }

  function checkTemplateChange(
    operation: 'edit' | 'deletion',
    committed: boolean,
    expectDeniedStatus: (pending: typeof CLEAN) => void,
  ): void {
    const expected = { ...CLEAN };
    if (operation === 'edit') {
      write(TEMPLATE, EDITED);
      expected.modified = 1;
    } else {
      fs.unlinkSync(path.join(root, TEMPLATE));
      expected.removed = 1;
    }
    if (committed) {
      commit();
      expect(git('status', '--porcelain')).toBe('');
    }
    expectStatus(expected);
    expectDeniedStatus(expected);
    expectStatus(expected);
    write(TEMPLATE, ORIGINAL);
    expectStatus(CLEAN);
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-shopify-')));
    write('.gitignore', '.codegraph/\n');
    // Keep the layout as a theme marker without indexing it.
    write('codegraph.json', JSON.stringify({ exclude: [MARKER] }));
    write(MARKER, '{{ content_for_layout }}\n');
    write('sections/hero.liquid', '{% assign title = "Hero" %}<p>{{ title }}</p>\n');
    write(TEMPLATE, ORIGINAL);
  });

  async function indexFixture(file = TEMPLATE): Promise<void> {
    git('init', '-q');
    commit();

    const graph = CodeGraph.initSync(root);
    try {
      expect((await graph.indexAll()).success).toBe(true);
      expect(graph.getFile(file)?.language).toBe('liquid');
      const { queries } = graph as unknown as {
        queries: { getMetadata: (key: string) => string | null };
      };
      const head = git('rev-parse', 'HEAD').trim();
      expect(queries.getMetadata('indexed_at_commit')).toBe(head);
      expect(JSON.parse(queries.getMetadata('indexed_dirty_paths')!)).toEqual({ commit: head, paths: [] });
    } finally {
      graph.close();
    }
    expect(git('status', '--porcelain')).toBe('');
  }

  afterEach(() => {
    fs.rmSync(root, { recursive: true });
  });

  it.runIf(canDenyAccess)('stays clean while marker access is denied and after it returns', async () => {
    await indexFixture();
    expectStatus(CLEAN);
    withDeniedMarker(() => expectStatus(CLEAN));
    expectStatus(CLEAN);
  });

  it.runIf(canDenyAccess).each([
    { operation: 'edit', committed: false },
    { operation: 'deletion', committed: false },
    { operation: 'edit', committed: true },
    { operation: 'deletion', committed: true },
  ] as const)('reports a template $operation with an unreadable marker (committed=$committed)', async ({ operation, committed }) => {
    await indexFixture();
    checkTemplateChange(operation, committed, (expected) => withDeniedMarker(() => expectStatus(expected)));
  });

  it.each([
    { operation: 'edit', committed: false },
    { operation: 'deletion', committed: true },
  ] as const)('reports a template $operation with an injected marker denial (committed=$committed)', async ({ operation, committed }) => {
    await indexFixture();
    const preload = writeDenialPreload();
    expectStatus(CLEAN, preload);
    checkTemplateChange(operation, committed, (expected) => expectStatus(expected, preload));
  });

  it.each([TEMPLATE, 'sections/footer-group.json'])(
    'reports edits to Git-ignored %s selected by include during marker denial',
    async (file) => {
      const directory = path.posix.dirname(file) + '/';
      write('.gitignore', `.codegraph/\n${directory}\n`);
      write('codegraph.json', JSON.stringify({ include: [directory], exclude: [MARKER] }));
      write(file, ORIGINAL);
      await indexFixture(file);
      expect(git('check-ignore', '--', file).trim()).toBe(file);

      const preload = writeDenialPreload();
      expectStatus(CLEAN, preload);
      write(file, EDITED);
      expect(git('status', '--porcelain')).toBe('');
      const expected = { ...CLEAN, modified: 1 };
      expectStatus(expected);
      expectStatus(expected, preload);
      expectStatus(expected);
      write(file, ORIGINAL);
      expectStatus(CLEAN, preload);
    },
  );
});
