/**
 * `codegraph diff`: semantic merge conflicts between two refs, end to end
 * against the built binary and a real git repository. The scenario is the one
 * git cannot see: one branch renames a function while the other adds a caller
 * in a different file, so the textual merge is clean and the program is broken.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

// Each run of the command indexes up to three commits, and a test may run it several times.
vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

let dir: string;
let cache: string;

function git(...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function write(rel: string, content: string): void {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function commitAll(message: string): void {
  git('add', '-A');
  git('commit', '-m', message);
}

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [BIN, 'diff', ...args, '--path', dir], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_WASM_RELAUNCHED: '1',
      CODEGRAPH_REF_CACHE: cache,
    },
    timeout: 240_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-diff-')));
  cache = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-diff-cache-'));
  git('init', '-q');
  write('lib.ts', 'export function compute(x: number) { return x * 2; }\n');
  write('app.ts', "import { compute } from './lib';\nexport function main() { return compute(1); }\n");
  commitAll('base');
  git('branch', '-M', 'main');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cache, { recursive: true, force: true });
});

describe('codegraph diff', () => {
  it('finds a caller added on one branch to a function the other renamed', () => {
    git('checkout', '-q', '-b', 'rename');
    write('lib.ts', 'export function calculate(x: number) { return x * 2; }\n');
    write('app.ts', "import { calculate } from './lib';\nexport function main() { return calculate(1); }\n");
    commitAll('rename compute');

    git('checkout', '-q', 'main');
    git('checkout', '-q', '-b', 'caller');
    write('extra.ts', "import { compute } from './lib';\nexport function extra() { return compute(2); }\n");
    commitAll('add caller');

    const res = run('rename', 'caller', '--json');
    expect(res.stderr).not.toContain('failed');
    const report = JSON.parse(res.stdout);
    expect(report.textualConflict).toBe(false);
    const broken = report.conflicts.filter((c: { kind: string }) => c.kind === 'broken-caller');
    expect(broken).toHaveLength(1);
    expect(broken[0].symbol).toContain('compute');
    expect(broken[0].dependents.join(' ')).toContain('extra');
    expect(res.status).toBe(1);
  });

  it('exits 0 for independent changes', () => {
    git('checkout', '-q', '-b', 'one');
    write('one.ts', 'export function one() { return 1; }\n');
    commitAll('one');
    git('checkout', '-q', 'main');
    git('checkout', '-q', '-b', 'two');
    write('two.ts', 'export function two() { return 2; }\n');
    commitAll('two');

    const res = run('one', 'two');
    expect(res.stdout).toContain('No semantic conflicts');
    expect(res.status).toBe(0);
  });

  describe('a merge that is fine, or broken, in a way the first version got wrong', () => {
    const kinds = (res: ReturnType<typeof run>) =>
      JSON.parse(res.stdout).conflicts.map((c: { kind: string; symbol: string }) => c.kind);
    /** A branch off main holding these files. */
    function branch(name: string, files: Record<string, string>): void {
      git('checkout', '-q', '-b', name, 'main');
      for (const [rel, content] of Object.entries(files)) write(rel, content);
      commitAll(name);
      git('checkout', '-q', 'main');
    }
    const test = (...bodies: string[]) =>
      "import { it, expect } from 'vitest';\nimport { compute } from '../lib';\n" +
      bodies.map((b, i) => `\nit('case ${i}', () => {\n  ${b}\n});\n`).join('');

    it('finds a test that calls what the other branch renamed, in a new file or an old one', () => {
      write('__tests__/old.test.ts', test('expect(compute(1)).toBe(2);'));
      commitAll('a test');
      branch('rename', {
        'lib.ts': 'export function calculate(x: number) { return x * 2; }\n',
        'app.ts': "import { calculate } from './lib';\nexport function main() { return calculate(1); }\n",
        '__tests__/old.test.ts': test('expect(compute(1)).toBe(2);').replace(/compute/g, 'calculate'),
      });
      branch('new-file', { '__tests__/new.test.ts': test('expect(compute(3)).toBe(6);') });
      branch('old-file', {
        '__tests__/old.test.ts': test('expect(compute(1)).toBe(2);', 'expect(compute(3)).toBe(6);'),
      });

      for (const [name, rel] of [['new-file', '__tests__/new.test.ts'], ['old-file', '__tests__/old.test.ts']] as const) {
        const res = run('rename', name, '--json');
        const broken = JSON.parse(res.stdout).conflicts.filter((c: { kind: string }) => c.kind === 'broken-caller');
        expect(broken, name).toHaveLength(1);
        expect(broken[0].dependents, name).toEqual([`${rel} (file)`]);
        expect(res.status, name).toBe(1);
      }
    });

    it('accepts a caller of a function that gained an optional parameter, not a required one', () => {
      branch('optional', { 'lib.ts': 'export function compute(x: number, by?: number) { return x * (by ?? 2); }\n' });
      branch('required', { 'lib.ts': 'export function compute(x: number, by: number) { return x * by; }\n' });
      branch('caller', { 'extra.ts': "import { compute } from './lib';\nexport function extra() { return compute(2); }\n" });

      const fine = run('optional', 'caller', '--json');
      expect(kinds(fine)).toEqual([]);
      expect(fine.status).toBe(0);
      expect(kinds(run('required', 'caller', '--json'))).toEqual(['broken-caller']);
    });

    it('accepts edits to two methods of a class, and flags two edits of one method', () => {
      const store = (one: string, two: string) =>
        `export class Store {\n  one(id: string) {\n    return ${one};\n  }\n\n  size() {\n    return 0;\n  }\n\n  two() {\n    return ${two};\n  }\n}\n`;
      write('store.ts', store('id', '1'));
      commitAll('a class');
      branch('one', { 'store.ts': store('id.trim()', '1') });
      branch('two', { 'store.ts': store('id', '2') });
      branch('one-too', { 'store.ts': store('id.toLowerCase()', '1') });

      const fine = run('one', 'two', '--json');
      expect(kinds(fine)).toEqual([]);
      expect(fine.status).toBe(0);
      const report = JSON.parse(run('one', 'one-too', '--json').stdout);
      expect(report.conflicts.map((c: { symbol: string }) => c.symbol)).toEqual(['Store::one (method, store.ts)']);
    });

    describe('when one side moves what the other builds on', () => {
      const rest = 'export function size(items: string[]) { return items.length; }\n';
      const under = (params = 'items: string[]') =>
        `export function under(${params}) {\n  return items.filter((i) => i.startsWith('a'));\n}\n`;
      const page = (imports: string, more = '') =>
        `${imports}\n\nexport function page(items: string[]) {\n  const found = under(items);\n  return found.join(', ');\n}\n${more}`;
      const caller = { 'count.ts': "import { under } from './nodes';\nexport function count(i: string[]) { return under(i).length; }\n" };

      beforeEach(() => {
        write('nodes.ts', under() + '\n' + rest);
        write('page.ts', page("import { under } from './nodes';"));
        commitAll('nodes and a page');
      });
      /** A branch that moves page.ts into a folder, fixing its import. */
      function movePage(): void {
        git('checkout', '-q', '-b', 'move-file', 'main');
        fs.mkdirSync(path.join(dir, 'lib'));
        git('mv', 'page.ts', 'lib/page.ts');
        write('lib/page.ts', page("import { under } from '../nodes';"));
        commitAll('move page');
        git('checkout', '-q', 'main');
      }
      const report = (a: string, b: string) => {
        const res = run(a, b, '--json');
        const out = JSON.parse(res.stdout);
        // Each of these is a merge git makes by itself: there is a tree to look at.
        expect(out.textualConflict).toBe(false);
        expect(res.status).toBe(out.conflicts.length > 0 ? 1 : 0);
        return out.conflicts.map((c: { kind: string; symbol: string }) => `${c.kind} ${c.symbol}`);
      };

      it('accepts an edit to a file the other side moved, unless what it adds breaks there', () => {
        movePage();
        const more = '\nexport function second(items: string[]) { return under(items).length; }\n';
        branch('edit', { 'page.ts': page("import { under } from './nodes';", more) });
        // Its own import line, written for the old folder.
        const late = "\nimport { size } from './nodes';\nexport function total(items: string[]) { return size(items); }\n";
        branch('edit-import', { 'page.ts': page("import { under } from './nodes';", late) });

        expect(report('move-file', 'edit')).toEqual([]);
        expect(report('edit', 'move-file')).toEqual([]);
        expect(report('move-file', 'edit-import')).toEqual(['delete-vs-edit page.ts (file)']);
      });

      it('reports an import of a file that is not code when it breaks where the file went', () => {
        const old = "import { under } from './nodes';";
        const json = "\nimport data from './data.json';\nexport const k: number = data.k;\n";
        write('theme.css', 'a {}\n');
        commitAll('a stylesheet');
        movePage();
        branch('json', { 'data.json': '{"k":1}\n', 'page.ts': page(old, json) });
        branch('css-only', { 'page.ts': page(old, "\nimport './theme.css';\n") });
        // Reaches a file from either folder.
        branch('fine', {
          'lib/data.json': '{"k":1}\n',
          'data.json': '{"k":1}\n',
          'page.ts': page(old, json + "import * as fs from 'fs';\nexport const f = fs;\n"),
        });

        expect(report('move-file', 'json')).toEqual(['delete-vs-edit page.ts (file)']);
        expect(report('json', 'move-file')).toEqual(['delete-vs-edit page.ts (file)']);
        expect(report('move-file', 'css-only')).toEqual(['delete-vs-edit page.ts (file)']);
        expect(report('move-file', 'fine')).toEqual([]);
        expect(JSON.parse(run('--cherry-pick', 'json', '--onto', 'move-file', '--json').stdout).verdict).toBe('conflicts');
        expect(JSON.parse(run('--rebase', 'json', '--onto', 'move-file', '--json').stdout).status).toBe('breaks-at-commit');
      });

      it('reports an import of a file the other side moved or deleted, unless both went together', () => {
        const old = "import { under } from './nodes';";
        const json = "\nimport data from './data.json';\nexport const k: number = data.k;\n";
        write('data.json', '{"k":1}\n');
        write('setup.ts', 'console.log(1);\n');
        commitAll('data');
        branch('import-json', { 'page.ts': page(old, json) });
        branch('import-setup', { 'app.ts': "import './setup';\nimport { compute } from './lib';\nexport function main() { return compute(1); }\n" });
        const move = (name: string, ...files: string[]) => {
          git('checkout', '-q', '-b', name, 'main');
          fs.mkdirSync(path.join(dir, 'lib'));
          for (const f of files) git('mv', f, `lib/${f}`);
          if (files.includes('page.ts')) write('lib/page.ts', page("import { under } from '../nodes';"));
          commitAll(name);
          git('checkout', '-q', 'main');
        };
        move('move-json', 'data.json');
        move('move-setup', 'setup.ts');
        move('move-both', 'data.json', 'page.ts');
        git('checkout', '-q', '-b', 'delete-json', 'main');
        git('rm', '-q', 'data.json');
        commitAll('delete json');
        git('checkout', '-q', 'main');

        expect(report('move-json', 'import-json')).toEqual(['broken-caller data.json (file)']);
        expect(report('import-json', 'delete-json')).toEqual(['broken-caller data.json (file)']);
        expect(report('move-setup', 'import-setup')).toEqual(['broken-caller setup.ts (file)']);
        expect(report('move-both', 'import-json')).toEqual([]);
        expect(report('move-setup', 'import-json')).toEqual([]);
        expect(JSON.parse(run('--cherry-pick', 'import-json', '--onto', 'move-json', '--json').stdout).verdict).toBe('conflicts');
        expect(JSON.parse(run('--rebase', 'import-json', '--onto', 'move-json', '--json').stdout).status).toBe('breaks-at-commit');
      });

      it('rebases a commit that imports a file an earlier one adds', () => {
        git('checkout', '-q', '-b', 'topic', 'main');
        write('late.json', '{"k":1}\n');
        commitAll('add json');
        write('late.ts', "import data from './late.json';\nexport const k: number = data.k;\n");
        commitAll('import it');
        git('checkout', '-q', 'main');
        write('unrelated.ts', 'export const unrelated = 1;\n');
        commitAll('main moves on');
        expect(JSON.parse(run('--rebase', 'topic', '--onto', 'main', '--json').stdout).status).toBe('safe');
      });

      it('reads an import through a path alias by the config each side has', () => {
        const config = (folder: string) => `{ "compilerOptions": { /* ours */ "paths": { "@/*": ["./${folder}/*"], "#x/*": ["./data/*"] } } }\n`;
        const use = (spec: string) => `import * as fs from 'fs';\nimport d from '${spec}';\nexport const used = [fs, d];\n`;
        write('tsconfig.json', config('data'));
        write('data/k.json', '{"k":1}\n');
        commitAll('data behind an alias');
        branch('use-alias', { 'use.ts': use('@/k.json') });
        branch('use-other', { 'use.ts': use('#x/k.json') });
        const move = (name: string, newConfig?: string) => {
          git('checkout', '-q', '-b', name, 'main');
          fs.mkdirSync(path.join(dir, 'store'));
          git('mv', 'data/k.json', 'store/k.json');
          if (newConfig) write('tsconfig.json', newConfig);
          commitAll(name);
          git('checkout', '-q', 'main');
        };
        move('move');
        move('move-and-config', config('store'));
        branch('config-only', { 'tsconfig.json': config('elsewhere') });

        expect(report('move', 'use-alias')).toEqual(['broken-caller data/k.json (file)']);
        expect(report('move-and-config', 'use-alias')).toEqual([]);
        expect(report('move-and-config', 'use-other')).toEqual(['broken-caller data/k.json (file)']);
        const res = run('config-only', 'use-alias', '--json');
        expect(JSON.parse(res.stdout).conflicts[0].message).toContain('no longer reached by that path');
      });

      it('reads an alias of a bundler, a manifest and a workspace package, and a stylesheet', () => {
        const vite = (folder: string) =>
          `import path from 'path';\nexport default { resolve: { alias: { '@': path.resolve(__dirname, './${folder}') } } };\n`;
        const use = (spec: string) => ({ 'use.ts': `import d from '${spec}';\nexport const used = d;\n` });
        write('vite.config.ts', vite('data'));
        write('package.json', '{ "name": "root", "imports": { "#data/*": "./data/*" } }\n');
        write('packages/ui/package.json', '{ "name": "@acme/ui" }\n');
        write('packages/ui/k.json', '{ "ui": true }\n');
        write('data/k.json', '{"k":1}\n');
        write('data/bg.png', 'png\n');
        commitAll('four ways in');
        branch('by-vite', use('@/k.json'));
        branch('by-manifest', use('#data/k.json'));
        branch('by-package', use('@acme/ui/k.json'));
        branch('by-style', { 'a.css': 'a { background: url(data/bg.png); }\n' });
        git('checkout', '-q', '-b', 'move', 'main');
        // Where `@/` would look without the config.
        fs.mkdirSync(path.join(dir, 'src'));
        git('mv', 'data/k.json', 'src/k.json');
        git('mv', 'data/bg.png', 'src/bg.png');
        git('mv', 'packages/ui/k.json', 'packages/ui/moved.json');
        commitAll('move all');
        git('branch', 'move-only');
        write('vite.config.ts', vite('src'));
        commitAll('and the alias');
        git('checkout', '-q', 'main');

        expect(report('move-only', 'by-vite')).toEqual(['broken-caller data/k.json (file)']);
        expect(report('move', 'by-vite')).toEqual([]);
        expect(report('move', 'by-manifest')).toEqual(['broken-caller data/k.json (file)']);
        expect(report('move', 'by-package')).toEqual(['broken-caller packages/ui/k.json (file)']);
        expect(report('move', 'by-style')).toEqual(['broken-caller data/bg.png (file)']);
      });

      it('reads a tsconfig alias when webpack also lists folders to look in', () => {
        write('tsconfig.json', '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }\n');
        write('webpack.config.js', "const path = require('path');\nmodule.exports = { resolve: { modules: [path.resolve(__dirname, 'src'), 'node_modules'] } };\n");
        write('src/data/d.json', '{"k":1}\n');
        commitAll('an alias and a webpack folder');
        git('checkout', '-q', '-b', 'move', 'main');
        git('mv', 'src/data', 'src/fixtures');
        commitAll('move the data');
        git('checkout', '-q', 'main');
        branch('use', { 'src/use.ts': "import d from '@/data/d.json';\nexport const k = d;\n" });

        expect(report('move', 'use')).toEqual(['broken-caller src/data/d.json (file)']);
      });

      it('rebases a commit that imports through an alias an earlier one sets', () => {
        write('data/k.json', '{"k":1}\n');
        commitAll('data');
        git('checkout', '-q', '-b', 'topic', 'main');
        write('tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./data/*"] } } }\n');
        commitAll('an alias');
        write('use.ts', "import d from '@/k.json';\nexport const used = d;\n");
        commitAll('use it');
        git('checkout', '-q', 'main');
        write('unrelated.ts', 'export const unrelated = 1;\n');
        commitAll('main moves on');
        expect(JSON.parse(run('--rebase', 'topic', '--onto', 'main', '--json').stdout).status).toBe('safe');
      });

      it('follows a moved test file, which has no symbols of its own', () => {
        const tests = (from: string, more = '') =>
          `import { it, expect } from 'vitest';\nimport { compute } from '${from}';\n\nit('one', () => {\n  expect(compute(1)).toBe(2);\n});\n\nit('two', () => {\n  expect(compute(2)).toBe(4);\n});\n${more}`;
        write('lib.test.ts', tests('./lib'));
        write('data.json', '{"k":1}\n');
        commitAll('a test');
        git('checkout', '-q', '-b', 'move-test', 'main');
        fs.mkdirSync(path.join(dir, 'tests'));
        git('mv', 'lib.test.ts', 'tests/lib.test.ts');
        write('tests/lib.test.ts', tests('../lib'));
        commitAll('move the test');
        git('checkout', '-q', 'main');
        branch('more', { 'lib.test.ts': tests('./lib', "\nit('three', () => {\n  expect(compute(3)).toBe(6);\n});\n") });
        branch('more-json', { 'lib.test.ts': tests('./lib', "\nimport data from './data.json';\nit('k', () => {\n  expect(compute(data.k)).toBe(2);\n});\n") });

        expect(report('move-test', 'more')).toEqual([]);
        expect(report('move-test', 'more-json')).toEqual(['delete-vs-edit lib.test.ts (file)']);
      });

      it('does not take a file of a longer name, or a folder with no index, for the one imported', () => {
        const need = (spec: string) => ({ 'worker.js': `require('${spec}');\nmodule.exports = 1;\n` });
        write('polyfill.js', 'global.ready = true;\n');
        write('polyfill.test.js', "console.log('test');\n");
        write('config.json', '{"port":1}\n');
        commitAll('a polyfill and a config');
        git('checkout', '-q', '-b', 'move-polyfill', 'main');
        fs.mkdirSync(path.join(dir, 'lib'));
        git('mv', 'polyfill.js', 'lib/polyfill.js');
        commitAll('move the polyfill, not its test');
        git('checkout', '-q', '-b', 'split-config', 'main');
        fs.mkdirSync(path.join(dir, 'config'));
        git('mv', 'config.json', 'config/dev.json');
        write('config/prod.json', '{"port":2}\n');
        commitAll('split the config');
        git('checkout', '-q', '-b', 'config-index', 'split-config');
        write('config/index.js', "module.exports = require('./dev.json');\n");
        commitAll('and give it an index');
        git('checkout', '-q', 'main');
        branch('need-polyfill', need('./polyfill'));
        branch('need-config', need('./config'));

        expect(report('move-polyfill', 'need-polyfill')).toEqual(['broken-caller polyfill.js (file)']);
        expect(report('split-config', 'need-config')).toEqual(['broken-caller config.json (file)']);
        expect(report('config-index', 'need-config')).toEqual([]);
      });

      it('reports a call of a removed method that another class of that name still has', () => {
        const store = (body: string) => `export class Store {\n${body}  size() { return 0; }\n}\n`;
        const one = "  one(id: string) { return id; }\n";
        write('store.ts', store(one));
        write('other.ts', `export class Store {\n${one}}\n`);
        commitAll('two stores');
        branch('remove', { 'store.ts': store('') });
        branch('move', { 'kept.ts': store(one), 'store.ts': "export { Store } from './kept';\n" });
        branch('call', { 'use.ts': "import { Store } from './store';\nexport function use(s: Store) { return s.one('x'); }\n" });

        expect(report('remove', 'call')).toEqual(['broken-caller Store::one (method, store.ts)']);
        expect(report('move', 'call')).toEqual([]);
        expect(JSON.parse(run('--cherry-pick', 'call', '--onto', 'remove', '--json').stdout).verdict).toBe('missing-dependencies');
      });

      it('accepts a caller of a function that moved behind a re-export, and no other', () => {
        branch('caller', caller);
        branch('re-export', { 'under.ts': under(), 'nodes.ts': `export { under } from './under';\n\n${rest}` });
        branch('no-re-export', {
          'under.ts': under(),
          'nodes.ts': rest,
          'page.ts': page("import { under } from './under';"),
        });
        branch('changed-too', {
          'under.ts': under('items: string[], limit: number'),
          'nodes.ts': `export { under } from './under';\n\n${rest}`,
        });

        expect(report('re-export', 'caller')).toEqual([]);
        expect(report('no-re-export', 'caller')).toEqual(['broken-caller under (function, nodes.ts)']);
        expect(report('changed-too', 'caller')).toEqual(['broken-caller under (function, nodes.ts)']);
        const sweep = JSON.parse(run('--sweep', 'caller', '--branches', '*re-export', '--json').stdout);
        expect(Object.fromEntries(sweep.branches.map((b: { branch: string; status: string }) => [b.branch, b.status]))).toEqual({
          're-export': 'clean',
          'no-re-export': 'semantic-conflict',
        });
      });

      describe('and it is applied commit by commit', () => {
        const second = '\nexport function second(items: string[]) { return under(items).length; }\n';
        const third = '\nexport function third(items: string[]) { return second(items) + 1; }\n';
        const late = "\nimport { size } from './nodes';\nexport function total(items: string[]) { return size(items); }\n";
        const verdict = (...args: string[]) => {
          const res = run(...args, '--json');
          const out = JSON.parse(res.stdout);
          expect(out.textualConflict).toBe(false);
          const ok = out.verdict === 'safe' || out.status === 'safe';
          expect(res.status).toBe(ok ? 0 : 1);
          return out;
        };

        it('accepts a commit whose file or callee moved on the target, unless it breaks there', () => {
          movePage();
          const old = "import { under } from './nodes';";
          branch('edit', { 'page.ts': page(old, second) });
          // An edit inside a function the target only has at the new path.
          branch('edit-body', { 'page.ts': page(old).replace("', '", "'; '") });
          branch('edit-import', { 'page.ts': page(old, late) });
          branch('caller', caller);
          branch('re-export', { 'under.ts': under(), 'nodes.ts': `export { under } from './under';\n\n${rest}` });
          branch('no-re-export', { 'under.ts': under(), 'nodes.ts': rest, 'page.ts': page("import { under } from './under';") });

          expect(verdict('--cherry-pick', 'edit', '--onto', 'move-file').verdict).toBe('safe');
          expect(verdict('--cherry-pick', 'edit-body', '--onto', 'move-file').verdict).toBe('safe');
          expect(verdict('--cherry-pick', 'edit-import', '--onto', 'move-file').verdict).toBe('conflicts');
          expect(verdict('--cherry-pick', 'caller', '--onto', 're-export').verdict).toBe('safe');
          const missing = verdict('--cherry-pick', 'caller', '--onto', 'no-re-export');
          expect(missing.verdict).toBe('missing-dependencies');
          expect(missing.missing.map((m: { kind: string; symbol: string }) => [m.kind, m.symbol])).toEqual([
            ['absent', 'under (function, nodes.ts)'],
          ]);
        });

        it('rebases commits that build on each other in a moved file, and names the one that breaks', () => {
          movePage();
          const old = "import { under } from './nodes';";
          git('checkout', '-q', '-b', 'topic', 'main');
          write('page.ts', page(old, second));
          commitAll('second');
          write('page.ts', page(old, second + third));
          commitAll('third, on second');
          write('page.ts', page(old, second.replace('.length', '.length + 1') + third));
          commitAll('edit second');
          const good = git('rev-parse', 'HEAD').trim();
          write('page.ts', page(old, second.replace('.length', '.length + 1') + third + late));
          commitAll('an import for the old folder');
          const bad = git('rev-parse', 'HEAD').trim();
          write('other.ts', 'export function other() { return 3; }\n');
          commitAll('unrelated');
          git('branch', 'topic-good', good);
          git('checkout', '-q', 'main');

          const fine = verdict('--rebase', 'topic-good', '--onto', 'move-file');
          expect(fine.commits.map((c: { verdict: string }) => c.verdict)).toEqual(['safe', 'safe', 'safe']);
          expect(fine.endConflicts).toEqual([]);

          const refs = git('for-each-ref');
          const broken = verdict('--rebase', 'topic', '--onto', 'move-file');
          expect(broken.firstBreaking).toBe(bad);
          expect(broken.commits.map((c: { verdict: string }) => c.verdict)).toEqual(['safe', 'safe', 'safe', 'conflicts', 'safe']);
          expect(broken.endConflicts).toHaveLength(1);
          // The trees it merged are on no branch, and nothing is checked out.
          expect(git('for-each-ref')).toBe(refs);
          expect(git('status', '--porcelain')).toBe('');
        });
      });

      it('indexes the merged tree only when something may have moved', () => {
        branch('caller', caller);
        branch('rename', {
          'nodes.ts': (under() + '\n' + rest).replace('under', 'beneath'),
          'page.ts': page("import { beneath as under } from './nodes';"),
        });
        const res = run('rename', 'caller');
        expect(res.status).toBe(1);
        expect(res.stderr.match(/indexing/g)).toHaveLength(3);
      });
    });

    it('indexes a commit again when another version of CodeGraph indexed it', () => {
      branch('one', { 'one.ts': 'export function one() { return 1; }\n' });
      expect(run('one', 'main').stderr).toContain('indexing');
      const cached = run('one', 'main').stderr;
      expect(cached).toContain('using cached index');
      expect(cached).not.toContain('indexing');

      for (const rel of fs.readdirSync(cache, { recursive: true }) as string[]) {
        if (path.basename(rel) !== '.codegraph-ref-done') continue;
        const marker = path.join(cache, rel);
        fs.writeFileSync(marker, fs.readFileSync(marker, 'utf8').replace(/extraction-\d+/, 'extraction-1'));
      }
      const again = run('one', 'main').stderr;
      expect(again).toContain('indexing');
      expect(again.split('\n')[0]).not.toContain('cached');
    });
  });

  it('does not call a line shift a change', () => {
    git('checkout', '-q', '-b', 'shift');
    write('lib.ts', '// a new leading comment\n\nexport function compute(x: number) { return x * 2; }\n');
    commitAll('shift lines');
    git('checkout', '-q', 'main');

    const res = run('shift', 'main', '--json');
    const report = JSON.parse(res.stdout);
    expect(report.a.removed).toEqual([]);
    expect(report.a.added).toEqual([]);
    expect(report.a.changed).toEqual([]);
    expect(report.a.moved).toBeGreaterThan(0);
  });

  describe('--sweep', () => {
    function makeBranches(): void {
      git('checkout', '-q', '-b', 'feature/rename');
      write('lib.ts', 'export function calculate(x: number) { return x * 2; }\n');
      write('app.ts', "import { calculate } from './lib';\nexport function main() { return calculate(1); }\n");
      commitAll('rename compute');
      git('checkout', '-q', 'main');
      git('checkout', '-q', '-b', 'feature/independent');
      write('other.ts', 'export function other() { return 3; }\n');
      commitAll('independent');
      git('checkout', '-q', 'main');
      git('checkout', '-q', '-b', 'merged');
      git('checkout', '-q', 'main');
      git('checkout', '-q', '-b', 'chore/caller');
      write('extra.ts', "import { compute } from './lib';\nexport function extra() { return compute(2); }\n");
      commitAll('add caller');
      git('checkout', '-q', 'main');
      // The target moves on: main itself now holds the rename.
      write('lib.ts', 'export function calculate(x: number) { return x * 2; }\n');
      write('app.ts', "import { calculate } from './lib';\nexport function main() { return calculate(1); }\n");
      commitAll('main renames compute');
    }

    it('ranks branches against the target and exits 1 on a conflict', () => {
      makeBranches();
      const res = run('--sweep', 'main', '--json');
      const report = JSON.parse(res.stdout);
      const status = Object.fromEntries(report.branches.map((b: { branch: string; status: string }) => [b.branch, b.status]));
      expect(status['chore/caller']).toBe('semantic-conflict');
      expect(status['feature/independent']).toBe('clean');
      expect(status['merged']).toBe('up-to-date');
      // The target is never compared with itself, and the worst case comes first.
      expect(status['main']).toBeUndefined();
      expect(report.branches[0].branch).toBe('chore/caller');
      expect(res.status).toBe(1);
    });

    it('limits the sweep to branches matching --branches', () => {
      makeBranches();
      const report = JSON.parse(run('--sweep', 'main', '--branches', 'feature/*', '--json').stdout);
      expect(report.branches.map((b: { branch: string }) => b.branch).sort()).toEqual([
        'feature/independent',
        'feature/rename',
      ]);
    });

    it('rejects a bad --limit and an unknown target', () => {
      expect(run('--sweep', 'main', '--limit', '0').status).toBe(1);
      const res = run('--sweep', 'no-such-branch');
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('no-such-branch');
    });
  });

  describe('--cherry-pick', () => {
    let helperCommit: string;
    let callerCommit: string;

    beforeEach(() => {
      git('checkout', '-q', '-b', 'feat');
      write('lib.ts', 'export function compute(x: number) { return x * 2; }\nexport function helper() { return 7; }\n');
      commitAll('add helper');
      helperCommit = git('rev-parse', 'HEAD').trim();
      write(
        'app.ts',
        "import { compute, helper } from './lib';\nexport function main() { return compute(1); }\nexport function extra() { return helper(); }\n",
      );
      commitAll('use helper');
      callerCommit = git('rev-parse', 'HEAD').trim();
      git('checkout', '-q', 'main');
    });

    it('flags a commit that uses something the target lacks and names the commit that adds it', () => {
      const res = run('--cherry-pick', callerCommit, '--onto', 'main', '--json');
      const report = JSON.parse(res.stdout);
      expect(report.verdict).toBe('missing-dependencies');
      expect(report.missing).toHaveLength(1);
      expect(report.missing[0].kind).toBe('absent');
      expect(report.missing[0].symbol).toContain('helper');
      expect(report.prerequisites[0].commits.map((c: { sha: string }) => c.sha)).toEqual([helperCommit]);
      expect(res.status).toBe(1);
    });

    it('is safe once the prerequisite is on the target', () => {
      git('cherry-pick', helperCommit);
      const res = run('--cherry-pick', callerCommit, '--onto', 'main', '--json');
      const report = JSON.parse(res.stdout);
      expect(report.verdict).toBe('safe');
      expect(res.status).toBe(0);
    });

    it('is safe for a self-contained commit', () => {
      const res = run('--cherry-pick', helperCommit, '--onto', 'main', '--json');
      expect(JSON.parse(res.stdout).verdict).toBe('safe');
      expect(res.status).toBe(0);
    });

    it('needs --onto and refuses a root commit', () => {
      expect(run('--cherry-pick', callerCommit).status).toBe(1);
      const root = git('rev-list', '--max-parents=0', 'main').trim();
      const res = run('--cherry-pick', root, '--onto', 'main');
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('root commit');
    });
  });

  describe('--rebase', () => {
    let middle: string;

    function makeTopic(): void {
      git('checkout', '-q', '-b', 'topic');
      write('one.ts', 'export function one() { return 1; }\n');
      commitAll('add one');
      write('extra.ts', "import { compute } from './lib';\nexport function extra() { return compute(2); }\n");
      commitAll('call compute');
      middle = git('rev-parse', 'HEAD').trim();
      write('three.ts', 'export function three() { return 3; }\n');
      commitAll('add three');
      git('checkout', '-q', 'main');
    }

    function renameOnMain(): void {
      write('lib.ts', 'export function calculate(x: number) { return x * 2; }\n');
      write('app.ts', "import { calculate } from './lib';\nexport function main() { return calculate(1); }\n");
      commitAll('rename compute');
    }

    it('names the first commit that breaks against the new base', () => {
      makeTopic();
      renameOnMain();
      const res = run('--rebase', 'topic', '--onto', 'main', '--json');
      const report = JSON.parse(res.stdout);
      expect(report.status).toBe('breaks-at-commit');
      expect(report.firstBreaking).toBe(middle);
      expect(report.commits.map((c: { verdict: string }) => c.verdict)).toEqual(['safe', 'missing-dependencies', 'safe']);
      expect(report.endConflicts.length).toBeGreaterThan(0);
      expect(res.status).toBe(1);
    });

    it('is safe when the new base changed something unrelated', () => {
      makeTopic();
      write('unrelated.ts', 'export function unrelated() { return 0; }\n');
      commitAll('main moves on');
      const res = run('--rebase', 'topic', '--onto', 'main', '--json');
      const report = JSON.parse(res.stdout);
      expect(report.status).toBe('safe');
      expect(report.firstBreaking).toBeNull();
      expect(res.status).toBe(0);
    });

    it('reports a branch that is already on the target, or already merged', () => {
      makeTopic();
      expect(JSON.parse(run('--rebase', 'topic', '--onto', 'main', '--json').stdout).status).toBe('fast-forward');
      git('merge', '-q', '--ff-only', 'topic');
      expect(JSON.parse(run('--rebase', 'topic', '--onto', 'main', '--json').stdout).status).toBe('nothing-to-rebase');
    });

    it('needs --onto', () => {
      expect(run('--rebase', 'main').status).toBe(1);
    });
  });

  it('reports an unknown ref plainly', () => {
    const res = run('main', 'no-such-branch');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no-such-branch');
  });
});
