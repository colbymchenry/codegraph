import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { applyDiff, buildSnapshot, diffGraphs, type SnapshotNodeInput } from '../src/graph/graph-diff';
import { replayCommits } from '../src/graph/rebase';
import { analyzeMerge } from '../src/graph/merge-conflicts';
import { analyzeCherryPick } from '../src/graph/cherry-pick';
import { aliasPatterns, configuredFolder, toolAliases } from '../src/graph/config-aliases';
import { importsIn, reachedPath } from '../src/graph/local-imports';
import { keyAfterRename } from '../src/graph/merged-tree';
import { acceptsSameCalls } from '../src/graph/signature-compat';
import { textOutsideMembers } from '../src/graph/member-text';

let nextId = 0;
function fn(file: string, name: string, line: number, extra: Partial<SnapshotNodeInput> = {}): SnapshotNodeInput {
  nextId += 1;
  return {
    id: `n${nextId}`,
    kind: 'function',
    name,
    qualifiedName: `${file}::${name}`,
    filePath: file,
    startLine: line,
    signature: `${name}()`,
    ...extra,
  };
}
const file = (path: string) => fn(path, path, 1, { id: `file:${path}`, kind: 'file', qualifiedName: path });
const call = (s: SnapshotNodeInput, t: SnapshotNodeInput) => ({ source: s.id, target: t.id, kind: 'calls' });

describe('diffGraphs', () => {
  it('reports added, removed and changed symbols', () => {
    const before = buildSnapshot([fn('a.ts', 'keep', 1), fn('a.ts', 'gone', 5), fn('a.ts', 'edit', 9)], []);
    const after = buildSnapshot(
      [fn('a.ts', 'keep', 1), fn('a.ts', 'fresh', 5), fn('a.ts', 'edit', 9, { signature: 'edit(x)' })],
      [],
    );
    const d = diffGraphs(before, after);
    expect(d.added.map((n) => n.name)).toEqual(['fresh']);
    expect(d.removed.map((n) => n.name)).toEqual(['gone']);
    expect(d.changed.map((c) => [c.after.name, c.fields])).toEqual([['edit', ['signature']]]);
  });

  it('treats a line shift as a move, not remove + add', () => {
    const before = buildSnapshot([fn('a.ts', 'f', 1), fn('a.ts', 'g', 10)], []);
    const after = buildSnapshot([fn('a.ts', 'f', 1), fn('a.ts', 'g', 14)], []);
    const d = diffGraphs(before, after);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.changed).toEqual([]);
    expect(d.movedCount).toBe(1);
  });

  it('keeps overloads apart by ordinal', () => {
    const before = buildSnapshot([fn('a.ts', 'f', 1), fn('a.ts', 'f', 5)], []);
    const after = buildSnapshot([fn('a.ts', 'f', 1)], []);
    expect(diffGraphs(before, after).removed).toHaveLength(1);
  });

  it('diffs edges by symbol key, ignoring contains', () => {
    const f1 = fn('a.ts', 'f', 1);
    const g1 = fn('a.ts', 'g', 5);
    const f2 = fn('a.ts', 'f', 1);
    const g2 = fn('a.ts', 'g', 5);
    const before = buildSnapshot([f1, g1], [{ source: f1.id, target: g1.id, kind: 'contains' }]);
    const after = buildSnapshot([f2, g2], [call(f2, g2), { source: f2.id, target: g2.id, kind: 'contains' }]);
    const d = diffGraphs(before, after);
    expect(d.edgesAdded).toHaveLength(1);
    expect(d.edgesRemoved).toHaveLength(0);
  });

  it('counts call sites, so one more use of the same symbol is a new dependency', () => {
    const snap = (calls: number) => {
      const f = fn('a.ts', 'f', 1);
      const g = fn('a.ts', 'g', 5);
      return buildSnapshot([f, g], Array.from({ length: calls }, () => call(f, g)));
    };
    const more = diffGraphs(snap(1), snap(3));
    expect([more.edgesAdded.length, more.edgesRemoved.length]).toEqual([1, 0]);
    expect([...applyDiff(snap(1), more).edges.values()]).toEqual([3]);
    const fewer = diffGraphs(snap(2), snap(1));
    expect([fewer.edgesAdded.length, fewer.edgesRemoved.length]).toEqual([0, 1]);
    expect([...applyDiff(snap(1), diffGraphs(snap(1), snap(0))).edges.values()]).toEqual([]);
  });

  it('keeps a dependency of top-level code under its file, without listing the file as a symbol', () => {
    const f = fn('a.ts', 'f', 1);
    const snap = buildSnapshot([file('a.test.ts'), f], [call(file('a.test.ts'), f)]);
    expect(snap.nodes.size).toBe(1);
    expect(snap.edges.size).toBe(1);
  });
});

describe('acceptsSameCalls', () => {
  it.each([
    ['(a: string): void', '(a: string, limit?: number): void'],
    ['(a: string): void', '(a: string, limit = 5, ...rest: string[]): void'],
    ['(): void', '(opts: { a: number } = {}): void'],
    ['(a: Map<string, number>): void', '(a: Map<string, number>, cb: (x: number) => void = () => {}): void'],
    ['(a: string,\n b: number): void', '(a: string, b: number): void'],
    ['(self, a) -> int', '(self, a, *, b=None, **kw) -> int'],
    ['(a int) error', '(a int, opts ...Option) error'],
    ['(x: Int): Int', '(x: Int, y: Int = 1): Int'],
  ])('%s -> %s', (before, after) => expect(acceptsSameCalls(before, after)).toBe(true));

  it.each([
    ['a required parameter', '(a: string): void', '(a: string, b: number): void'],
    ['a required one after an optional one', '(self, a)', '(self, a, *, b=1, c)'],
    ['an optional one put first', '(a: string): void', '(b?: number, a: string): void'],
    ['a parameter gone', '(a: string, b?: number): void', '(a: string): void'],
    ['another type', '(a: string): void', '(a: number): void'],
    ['another return type', '(a: string): void', '(a: string, b?: number): string'],
    ['a nullable type, which is still required', '(x: Int): Int', '(x: Int, y: Int?): Int'],
    ['a callback type, whose arrow is no default', '(a: string): void', '(a: string, cb: (x: number) => void): void'],
    ['an `=` inside brackets', '(&self) -> u8', '(&self, x: impl Iterator<Item = u8>) -> u8'],
    ['an `=` inside a literal type', '(a: string): void', "(a: string, mode: 'x=y'): void"],
    ['no parameter list', 'x', 'y'],
    ['an unbalanced one', '(a: string', '(a: string, b?: number'],
  ])('is not fooled by %s', (_why, before, after) => expect(acceptsSameCalls(before, after)).toBe(false));
});

describe('imports of project files', () => {
  it('reads each way to write one', () => {
    const text = `import a from './a.json';\nimport {\n  b,\n} from "../b";\nimport './c.css';\nexport * from './d';
const e = require('./e.json');\nconst f = await import('./f');\nnew URL('./g.png', import.meta.url);
import fs from 'fs';\nimport x from '@/x.json';\nconst path = './not-an-import.json';`;
    expect([...importsIn(text, 'a.ts')]).toEqual([
      './a.json', '../b', './c.css', './d', './e.json', './f', './g.png', 'fs', '@/x.json',
    ]);
  });

  it.each([
    ['./data.json', 'src/data.json'],
    ['./data.json?raw', 'src/data.json'],
    ['./view', 'src/view.tsx'],
    ['./view.js', 'src/view.tsx'],
    ['./sub', 'src/sub'],
    ['./sub/', 'src/sub'],
    ['../', '.'],
    ['../top.css', 'top.css'],
    ['./top.css', null],
    ['./dat', null],
    ['./gone/data.json', null],
    ['../../outside.json', null],
    // A name another file only begins with: a test, or a copy kept beside it.
    ['./view.test', null],
    ['./data', 'src/data.json'],
    ['./data.json.bak', null],
    ['./polyfill', null],
    // Nor is a stylesheet or a note beside it what the import loads.
    ['./shim', null],
    ['./theme', 'src/theme.luau'],
    ['./native', 'src/native.ios.ts'],
    ['./types', 'src/types.d.ts'],
    // A folder without an index or a manifest is no module.
    ['./config', null],
    ['./config/', 'src/config'],
    // Nor is one whose only index is a stylesheet.
    ['./skin', null],
    ['./skin/', 'src/skin'],
    ['./pkg', 'src/pkg'],
  ])('%s from src/app.ts', (spec, found) => {
    const files = new Set([
      'top.css', 'src/app.ts', 'src/data.json', 'src/view.tsx', 'src/sub/index.ts', 'src/polyfill.test.js',
      'src/native.ios.ts', 'src/types.d.ts', 'src/config/dev.json', 'src/pkg/package.json',
      'src/skin/index.css', 'src/shim.css', 'src/shim.md', 'src/theme.css', 'src/theme.luau',
    ]);
    expect(reachedPath('src/app.ts', spec, { files, aliases: new Map() })).toBe(found);
  });

  it('reads an alias from the nearest config, then the top one, then by custom', () => {
    const files = new Set(['src/a.json', 'lib/a.json', 'lib/b.json', 'web/app/a.json', 'web/app/x.ts', 'web/fs/index.ts']);
    const at = (folder: string, replacement: string, declaresBaseUrl = false) => ({
      baseUrl: path.resolve('/', folder),
      declaresBaseUrl,
      patterns: [{ prefix: '@/', suffix: '', hasWildcard: true, replacements: [replacement] }],
    });
    const aliases = new Map([
      ['.', { typescript: at('.', 'lib/*') }],
      ['web', { typescript: at('web', './app/*', true) }],
    ]);
    const reach = (spec: string, from = 'web/app/x.ts', by: typeof aliases = aliases) =>
      reachedPath(from, spec, { files, aliases: by });
    expect(reach('@/a.json')).toBe('web/app/a.json');
    // The nearest config that sets it decides, as it does for the compiler.
    expect(reach('@/b.json')).toBeNull();
    expect(reach('@/a.json', 'lib/y.ts')).toBe('lib/a.json');
    expect(reach('app/a.json')).toBe('web/app/a.json');
    expect(reach('@/a.json', 'lib/y.ts', new Map())).toBe('src/a.json');
    expect(reach('react')).toBeNull();
    expect(reach('@/gone.json')).toBeNull();
  });
});

describe('aliases of a tool config', () => {
  const reach = (file: string, text: string, spec: string, files: string[]): string | null => {
    const patterns = toolAliases(file, text).sort((a, b) => b.prefix.length - a.prefix.length);
    const aliases = new Map([[configuredFolder(file)!, { tools: { baseUrl: path.resolve('/'), patterns } }]]);
    return reachedPath('src/app.ts', spec, { files: new Set(files), aliases });
  };

  it.each([
    ['vite.config.ts', "resolve: { alias: { '@': path.resolve(__dirname, './lib') } }"],
    ['vite.config.ts', "resolve: {\n  alias: {\n    '@': path.resolve(__dirname, 'lib'),\n  },\n}"],
    ['vite.config.mts', "resolve: { alias: { '@': fileURLToPath(new URL('./lib', import.meta.url)) } }"],
    ['vite.config.ts', "resolve: { alias: [{ find: '@', replacement: resolve(__dirname, 'lib') }] }"],
    ['vite.config.ts', "resolve: { alias: [{ find: /^@\\//, replacement: '/lib/' }] }"],
    ['vite.config.ts', "resolve: { alias: { '@/': '/lib/' } }"],
    ['vite.config.js', 'resolve: { alias: { "@": `${__dirname}/lib` } }'],
    ['vite.config.js', "resolve: { alias: { '@': __dirname + '/lib' } }"],
    ['vite.config.ts', "const root = path.resolve(__dirname, 'lib')\nexport default { resolve: { alias: { '@': root } } }"],
    ['vite.config.ts', "const alias = {\n  // '@': 'no',\n  '@': './lib',\n}\nexport default { resolve: { alias } }"],
    ['rollup.config.js', "plugins: [alias({ entries: [{ find: '@', replacement: './lib' }] })]"],
    ['webpack.config.js', "module.exports = { resolve: { alias: { '@': path.join(process.cwd(), 'lib') } } }"],
    [
      'build/webpack.base.conf.js',
      "const path = require('path')\nfunction resolve (dir) {\n  return path.join(__dirname, '..', dir)\n}\nmodule.exports = { resolve: { alias: { '@': resolve('lib') } } }",
    ],
    [
      'build/webpack.base.js',
      "const resolve = (dir) => path.join(__dirname, '..', dir);\nmodule.exports = { resolve: { alias: { '@': resolve('lib') } } }",
    ],
    [
      'config/webpack.config.js',
      "const root = path.dirname(__dirname);\nmodule.exports = { resolve: { alias: { '@': path.join(root, 'lib') } } }",
    ],
    ['vue.config.js', "chainWebpack: (config) => { config.resolve.alias.set('x', dir('x')).set('@', path.resolve('lib')) }"],
    ['next.config.js', "webpack(config) { config.resolve.alias['@'] = path.join(__dirname, 'lib'); return config; }"],
    ['svelte.config.js', "kit: { alias: { '@/*': 'lib/*' } }"],
    ['.babelrc', '{ "plugins": [["module-resolver", { "alias": { "@": "./lib" } }]] }'],
    ['jest.config.js', "moduleNameMapper: { '\\\\.css$': 'x', '^@/(.*)$': '<rootDir>/lib/$1' }"],
  ])('%s: %s', (file, text) => {
    expect(reach(file, text, '@/k.json', ['lib/k.json', 'src/app.ts'])).toBe('lib/k.json');
  });

  it('leaves out what is not a fixed path', () => {
    for (const text of [
      "alias: { '@': isTest ? './a' : './b' }",
      "alias: { '@': require.resolve('x') }",
      "import { root } from './paths';\nexport default { alias: { '@': path.join(root, 'lib') } }",
      "const at = (dir) => path.join(unknown, dir);\nexport default { alias: { '@': at('lib') } }",
      'alias: { ...shared }',
      'alias: getAliases()',
      "alias: { '@': path.resolve(__dirname, '../../outside') }",
    ]) {
      expect(toolAliases('vite.config.ts', text), text).toEqual([]);
    }
    expect(configuredFolder('src/vue-utils.ts')).toBeNull();
    expect(configuredFolder('src/webpack/app.ts')).toBeNull();
  });

  it('reads an exact key, webpack folders, and Nuxt without a word', () => {
    const files = ['lib/k.json'];
    expect(reach('webpack.config.js', "alias: { 'cfg$': './lib/k.json' }", 'cfg', files)).toBe('lib/k.json');
    expect(reach('webpack.config.js', "alias: { 'cfg$': './lib' }", 'cfg/k.json', files)).toBeNull();
    const modules = "modules: [path.resolve(__dirname, 'lib'), 'node_modules']";
    expect(reach('webpack.config.js', modules, 'k.json', files)).toBe('lib/k.json');
    expect(reach('nuxt.config.ts', 'export default {}', '~/k.json', ['app/k.json'])).toBe('app/k.json');
  });

  it('needs the compiler and the bundler both to reach it', () => {
    const map = (folder: string) => ({ baseUrl: path.resolve('/'), patterns: aliasPatterns('@', [folder]) });
    const at = (typescript: string, tools: string) =>
      reachedPath('a.ts', '@/k.json', {
        files: new Set(['new/k.json']),
        aliases: new Map([['.', { typescript: map(typescript), tools: map(tools) }]]),
      });
    expect(at('new', 'new')).toBe('new/k.json');
    expect(at('new', 'old')).toBeNull();
    expect(at('old', 'new')).toBeNull();
  });

  it('looks in webpack folders after every alias, not instead of one', () => {
    const map = (patterns: ReturnType<typeof aliasPatterns>) => ({ baseUrl: path.resolve('/'), patterns });
    const aliases = new Map([
      ['.', { typescript: map(aliasPatterns('@', ['src'])), tools: map(aliasPatterns('', ['src'])) }],
    ]);
    const reach = (spec: string, files: string[]) => reachedPath('src/a.ts', spec, { files: new Set(files), aliases });
    expect(reach('@/data/d.json', ['src/fixtures/d.json'])).toBeNull();
    expect(reach('@/data/d.json', ['src/data/d.json'])).toBe('src/data/d.json');
    expect(reach('data/d.json', ['src/data/d.json'])).toBe('src/data/d.json');
  });

  it('does not let a default stand in for an alias that is set', () => {
    const aliases = new Map([['.', { tools: { baseUrl: path.resolve('/'), patterns: aliasPatterns('@', ['data']) } }]]);
    expect(reachedPath('a.ts', '@/k.json', { files: new Set(['src/k.json']), aliases })).toBeNull();
  });

  it('takes only what the importing file can load for an import without its extension', () => {
    const reach = (from: string, ...files: string[]) =>
      reachedPath(from, './theme', { files: new Set(files), aliases: new Map() });
    expect(reach('a.ts', 'theme.css', '_theme.scss', 'theme.md')).toBeNull();
    expect(reach('a.scss', 'theme.js', 'theme.json', 'theme.md')).toBeNull();
    expect(reach('a.scss', 'theme.js', 'theme.scss')).toBe('theme.scss');
    expect(reach('a.scss', 'theme.js', '_theme.scss')).toBe('_theme.scss');
    // The same goes for the index of a folder.
    expect(reach('a.ts', 'theme/index.css', 'theme/_index.scss')).toBeNull();
    expect(reach('a.ts', 'theme/index.css', 'theme/index.js')).toBe('theme');
    expect(reach('a.scss', 'theme/index.js')).toBeNull();
    expect(reach('a.scss', 'theme/index.js', 'theme/_index.scss')).toBe('theme');
    // A component's import may be of its script or of its styles.
    expect(reach('a.vue', 'theme.md', 'theme.scss')).toBe('theme.scss');
    expect(reach('a.vue', 'theme.md', 'theme.ts')).toBe('theme.ts');
  });

  it('reads what a stylesheet and a template refer to', () => {
    const css = `@import './a.css'; @use "b"; @import url("e.css");
x { background: url(img/c.png) url('./d.svg#i') url(data:abc) url(https://x/y.png) url(/z.png) }`;
    expect([...importsIn(css, 'x.scss')]).toEqual(['./a.css', 'b', 'e.css', 'img/c.png', './d.svg#i']);
    // `:src` holds a variable, not a path.
    expect([...importsIn('<img src="./a.png"><img :src="b">', 'x.vue')]).toEqual(['./a.png']);
    const tree = { files: new Set(['s/_b.scss', 's/img/c.png', 's/d.svg', 'src/e.png']), aliases: new Map() };
    expect(reachedPath('s/x.scss', 'b', tree)).toBe('s/_b.scss');
    expect(reachedPath('s/x.scss', 'img/c.png', tree)).toBe('s/img/c.png');
    expect(reachedPath('s/x.scss', './d.svg#i', tree)).toBe('s/d.svg');
    expect(reachedPath('s/x.scss', '~@/e.png', tree)).toBe('src/e.png');
  });
});

describe('textOutsideMembers', () => {
  const at = (startLine: number, startColumn: number, endLine: number, endColumn: number) => ({
    startLine, startColumn, endLine, endColumn,
  });
  const lines = [
    'export class Store extends Base {',
    '  // Reads one.',
    '  @logged',
    '  one(id) {',
    '    return id;',
    '  }',
    '  static { setup(); }',
    '',
    '  two() { return 2; }',
    '}',
  ];
  const members = [at(4, 2, 6, 3), at(9, 2, 9, 21)];

  it('keeps the header and what is in no member, and drops members with their comments', () => {
    expect(textOutsideMembers(lines, at(1, 7, 10, 1), members)).toBe(
      'export class Store extends Base {\nstatic { setup(); }\n}',
    );
  });

  it('is the same whichever members are there', () => {
    expect(textOutsideMembers([...lines.slice(0, 7), '}'], at(1, 7, 8, 1), [members[0]!])).toBe(
      textOutsideMembers(lines, at(1, 7, 10, 1), members),
    );
  });

  it('cuts inside a line by column, and leaves a member written elsewhere alone', () => {
    const one = ['class A { a() { return "é"; } b; }', 'function x() {}'];
    expect(textOutsideMembers(one, at(1, 0, 1, 34), [at(1, 10, 1, 29), at(1, 30, 1, 31), at(2, 0, 2, 15)])).toMatch(
      /^class A \{\s+;\s\}$/,
    );
  });
});

describe('replayCommits', () => {
  it('lets a later commit use what an earlier one introduced, and names the first break', async () => {
    // Base has `run`. Commit 1 adds `helper`; commit 2 calls it.
    const run = () => fn('a.ts', 'run', 1);
    const base = buildSnapshot([run()], []);
    const h = fn('a.ts', 'helper', 5);
    const s1 = buildSnapshot([run(), h], []);
    const r2 = run();
    const h2 = fn('a.ts', 'helper', 5);
    const s2 = buildSnapshot([r2, h2], [{ source: r2.id, target: h2.id, kind: 'calls' }]);
    const onto = buildSnapshot([run()], []);
    const ok = await replayCommits(onto, [
      { sha: 'c1', subject: 'add helper', parent: base, commit: s1 },
      { sha: 'c2', subject: 'use helper', parent: s1, commit: s2 },
    ]);
    expect(ok.steps.map((s) => s.verdict)).toEqual(['safe', 'safe']);
    expect(ok.firstBreaking).toBeNull();

    // Skip commit 1's introduction on the target: commit 2 alone is missing `helper`.
    const broken = await replayCommits(onto, [{ sha: 'c2', subject: 'use helper', parent: s1, commit: s2 }]);
    expect(broken.firstBreaking?.sha).toBe('c2');
    expect(broken.firstBreaking?.analysis.missing[0]?.kind).toBe('absent');
  });

  it('applyDiff makes the change on top of a snapshot', () => {
    const before = buildSnapshot([fn('a.ts', 'f', 1), fn('a.ts', 'g', 5)], []);
    const after = buildSnapshot([fn('a.ts', 'f', 1, { signature: 'f(x)' }), fn('a.ts', 'h', 9)], []);
    const out = applyDiff(before, diffGraphs(before, after));
    expect([...out.nodes.values()].map((n) => n.name).sort()).toEqual(['f', 'h']);
  });
});

describe('analyzeCherryPick', () => {
  it('reports a symbol the commit uses that the target lacks', () => {
    const helper = fn('lib.ts', 'helper', 1);
    const user0 = fn('app.ts', 'run', 1);
    const parent = buildSnapshot([helper, user0], []);
    const h2 = fn('lib.ts', 'helper', 1);
    const u2 = fn('app.ts', 'run', 1);
    const commit = buildSnapshot([h2, u2, fn('app.ts', 'more', 9)], []);
    // The commit adds a call from `more` to `helper`.
    const m = fn('app.ts', 'more', 9);
    const commit2 = buildSnapshot([h2, u2, m], [{ source: m.id, target: h2.id, kind: 'calls' }]);
    const onto = buildSnapshot([fn('app.ts', 'run', 1)], []); // no helper
    const r = analyzeCherryPick(parent, commit2, onto);
    expect(r.missing.map((x) => [x.kind, x.usedBy.length])).toEqual([['absent', 1]]);
    expect(commit.nodes.size).toBe(3);
  });

  it('does not count symbols the commit introduces itself', () => {
    const parent = buildSnapshot([fn('a.ts', 'x', 1)], []);
    const nx = fn('a.ts', 'x', 1);
    const ny = fn('a.ts', 'y', 5);
    const commit = buildSnapshot([nx, ny], [{ source: nx.id, target: ny.id, kind: 'calls' }]);
    const onto = buildSnapshot([fn('a.ts', 'x', 1)], []);
    expect(analyzeCherryPick(parent, commit, onto).missing).toEqual([]);
  });

  it('flags a dependency whose signature differs on the target', () => {
    const parent = buildSnapshot([fn('l.ts', 'f', 1), fn('a.ts', 'g', 1)], []);
    const f = fn('l.ts', 'f', 1);
    const g = fn('a.ts', 'g', 1);
    const commit = buildSnapshot([f, g], [{ source: g.id, target: f.id, kind: 'calls' }]);
    const onto = buildSnapshot([fn('l.ts', 'f', 1, { signature: 'f(extra)' }), fn('a.ts', 'g', 1)], []);
    expect(analyzeCherryPick(parent, commit, onto).missing.map((x) => x.kind)).toEqual(['contract-changed']);
  });

  it('accepts a target whose signature only gained an optional parameter', () => {
    const parent = buildSnapshot([fn('l.ts', 'f', 1, { signature: '(a: string): void' }), fn('a.ts', 'g', 1)], []);
    const f = fn('l.ts', 'f', 1, { signature: '(a: string): void' });
    const g = fn('a.ts', 'g', 1);
    const commit = buildSnapshot([f, g], [call(g, f)]);
    const onto = (signature: string) => buildSnapshot([fn('l.ts', 'f', 1, { signature }), fn('a.ts', 'g', 1)], []);
    expect(analyzeCherryPick(parent, commit, onto('(a: string, b?: number): void')).missing).toEqual([]);
    expect(analyzeCherryPick(parent, commit, onto('(a: string, b: number): void')).missing).toHaveLength(1);
  });

  it('flags editing a symbol the target does not have, and is safe otherwise', () => {
    const parent = buildSnapshot([fn('a.ts', 'f', 1)], []);
    const commit = buildSnapshot([fn('a.ts', 'f', 1, { signature: 'f(x)' })], []);
    expect(analyzeCherryPick(parent, commit, buildSnapshot([], [])).missing.map((x) => x.kind)).toEqual(['edits-absent']);
    const same = buildSnapshot([fn('a.ts', 'f', 1)], []);
    expect(analyzeCherryPick(parent, commit, same).missing).toEqual([]);
  });
});

describe('analyzeMerge', () => {
  const baseNodes = () => [fn('lib.ts', 'compute', 1), fn('app.ts', 'main', 1)];

  it('flags a caller added on one side to a symbol the other renamed', () => {
    const bn = baseNodes();
    const base = buildSnapshot(bn, []);
    // A renames compute -> calculate.
    const a = buildSnapshot([fn('lib.ts', 'calculate', 1), fn('app.ts', 'main', 1)], []);
    // B adds a new function that calls compute.
    const b1 = [fn('lib.ts', 'compute', 1), fn('app.ts', 'main', 1), fn('app.ts', 'extra', 9)];
    const b = buildSnapshot(b1, [call(b1[2]!, b1[0]!)]);
    const m = analyzeMerge(base, a, b);
    const broken = m.conflicts.filter((c) => c.kind === 'broken-caller');
    expect(broken).toHaveLength(1);
    expect(broken[0]!.side).toBe('a');
    expect(broken[0]!.dependents[0]).toContain('extra');
  });

  describe('a file that uses a symbol outside any function', () => {
    const f = (signature = '(a: string): void') => fn('lib.ts', 'f', 1, { signature });
    const snap = (target: SnapshotNodeInput | null, kinds: string[], users: SnapshotNodeInput[] = []) => {
      const t = file('a.test.ts');
      const edges = target ? kinds.map((kind) => ({ source: t.id, target: target.id, kind })) : [];
      return buildSnapshot(
        [t, ...(target ? [target] : []), ...users],
        [...edges, ...users.map((u) => call(u, target!))],
      );
    };
    const dependents = (base: ReturnType<typeof snap>, a: ReturnType<typeof snap>, b: ReturnType<typeof snap>) =>
      analyzeMerge(base, a, b).conflicts.map((c) => [c.kind, c.dependents.map((d) => d.split('\0')[0])]);

    it('is a broken caller when the symbol goes', () => {
      expect(dependents(snap(f(), []), snap(null, []), snap(f(), ['imports', 'calls']))).toEqual([
        ['broken-caller', ['a.test.ts']],
      ]);
    });

    it('is one when it already used the symbol and now does so again', () => {
      expect(dependents(snap(f(), ['imports', 'calls']), snap(null, []), snap(f(), ['imports', 'calls', 'calls']))).toEqual([
        ['broken-caller', ['a.test.ts']],
      ]);
    });

    it('is not broken by a new signature when all it does is import', () => {
      const changed = f('(a: string, b: number): void');
      expect(dependents(snap(f(), []), snap(changed, []), snap(f(), ['imports']))).toEqual([]);
      expect(dependents(snap(f(), []), snap(changed, []), snap(f(), ['imports', 'calls']))).toHaveLength(1);
    });

    it('is not listed beside the function in it that makes the call', () => {
      const m = analyzeMerge(snap(f(), []), snap(null, []), snap(f(), ['imports'], [fn('a.test.ts', 'helper', 3)]));
      expect(m.conflicts).toHaveLength(1);
      expect(m.conflicts[0]!.dependents).toHaveLength(1);
      expect(m.conflicts[0]!.dependents[0]).toContain('helper');
      expect(m.conflicts[0]!.message).toContain('adds 1 use(s)');
    });
  });

  describe('with the merged tree to look at', () => {
    const by = (s: SnapshotNodeInput, t: SnapshotNodeInput, resolvedBy: string) => ({ ...call(s, t), metadata: { resolvedBy } });
    /** `f` moves from one file to another; the other side adds `g`, which calls it. */
    const conflicts = (from: string, to: string, before: string, after: string, callerImports = false) => {
      const base = buildSnapshot([fn(from, 'f', 1, { qualifiedName: 'f' })], []);
      const a = buildSnapshot([fn(to, 'f', 1, { qualifiedName: 'f' })], []);
      const [bf, bg] = [fn(from, 'f', 1, { qualifiedName: 'f' }), fn('app/g.go', 'g', 1)];
      const b = buildSnapshot([bf, bg], [by(bg, bf, before)]);
      const [mf, mg, other] = [fn(to, 'f', 1, { qualifiedName: 'f' }), fn('app/g.go', 'g', 1), fn(to, 'T', 9)];
      const gFile = file('app/g.go');
      const snapshot = buildSnapshot(
        [mf, mg, other, gFile],
        [by(mg, mf, after), ...(callerImports ? [{ ...by(gFile, other, 'import'), kind: 'imports' }] : [])],
      );
      return analyzeMerge(base, a, b, { snapshot, renames: { a: new Map(), b: new Map() } }).conflicts.length;
    };

    it('believes a link that an import made, not one the name was enough for', () => {
      expect(conflicts('app/a.ts', 'lib/b.ts', 'import', 'import')).toBe(0);
      expect(conflicts('app/a.ts', 'app/b.ts', 'import', 'exact-match')).toBe(1);
    });

    it('believes a link by name that always was one, inside a folder or into an imported file', () => {
      expect(conflicts('app/a.go', 'app/b.go', 'exact-match', 'exact-match')).toBe(0);
      expect(conflicts('app/a.go', 'lib/b.go', 'exact-match', 'exact-match')).toBe(1);
      expect(conflicts('app/a.go', 'lib/b.go', 'exact-match', 'exact-match', true)).toBe(0);
    });

    it('tells a method that moved from one of another class with the same name', () => {
      const member = (f: string) => fn(f, 'one', 3, { kind: 'method', qualifiedName: 'Store::one' });
      const type = (f: string) => fn(f, 'Store', 1, { kind: 'class', qualifiedName: 'Store' });
      /** Side a takes `one` out of app/a, leaving `left` there and `there` in app/b; `before` was in app/b already. */
      const conflicts = (before: SnapshotNodeInput[], left: SnapshotNodeInput[], there: SnapshotNodeInput[]) => {
        const was = [type('app/a'), ...before];
        const base = buildSnapshot([...was, member('app/a')], []);
        const a = buildSnapshot([...left, ...there], []);
        const [one, g] = [member('app/a'), fn('app/g', 'g', 1)];
        const b = buildSnapshot([...was, one, g], [by(g, one, 'instance-method')]);
        const target = there.find((n) => n.name === 'one')!;
        const snapshot = buildSnapshot([...left, ...there, g], [by(g, target, 'instance-method')]);
        return analyzeMerge(base, a, b, { snapshot, renames: { a: new Map(), b: new Map() } }).conflicts.length;
      };
      const other = [type('app/b'), member('app/b')];
      expect(conflicts(other, [type('app/a')], other)).toBe(1); // it was always there
      expect(conflicts([], [type('app/a')], other)).toBe(1); // new, but another class
      expect(conflicts([], [], other)).toBe(0); // the class moved, and the method with it
      expect(conflicts([], [type('app/a')], [member('app/b')])).toBe(0); // a Go method, its type left behind
    });

    it('follows a renamed file, in the name of a component too', () => {
      const renames = new Map([['a.svelte', 'ui/a.svelte']]);
      expect(keyAfterRename('a.svelte\0component\0a.svelte::a', renames)).toBe('ui/a.svelte\0component\0ui/a.svelte::a');
      expect(keyAfterRename('a.svelte\0function\0load', renames)).toBe('ui/a.svelte\0function\0load');
      expect(keyAfterRename('a.svelte\0file\0a.svelte', renames)).toBe('ui/a.svelte\0file\0ui/a.svelte');
      expect(keyAfterRename('c.ts\0function\0load', renames)).toBe('c.ts\0function\0load');
    });
  });

  it('does not call a new optional parameter a break', () => {
    const caller = () => {
      const f = fn('lib.ts', 'f', 1, { signature: '(a: string): void' });
      const g = fn('app.ts', 'g', 1);
      return buildSnapshot([f, g], [call(g, f)]);
    };
    const only = (signature: string) => buildSnapshot([fn('lib.ts', 'f', 1, { signature })], []);
    const base = only('(a: string): void');
    expect(analyzeMerge(base, only('(a: string, b?: number): void'), caller()).conflicts).toEqual([]);
    expect(analyzeMerge(base, only('(a: string, b: number): void'), caller()).conflicts).toHaveLength(1);
  });

  it('flags a symbol edited differently on both sides, not identically', () => {
    const base = buildSnapshot([fn('a.ts', 'f', 1)], []);
    const a = buildSnapshot([fn('a.ts', 'f', 1, { signature: 'f(a)' })], []);
    const b = buildSnapshot([fn('a.ts', 'f', 1, { signature: 'f(b)' })], []);
    const same = buildSnapshot([fn('a.ts', 'f', 1, { signature: 'f(a)' })], []);
    expect(analyzeMerge(base, a, b).conflicts.map((c) => c.kind)).toContain('both-changed');
    expect(analyzeMerge(base, a, same).conflicts.filter((c) => c.kind === 'both-changed')).toEqual([]);
  });

  it('flags delete-vs-edit', () => {
    const base = buildSnapshot([fn('a.ts', 'f', 1)], []);
    const deleted = buildSnapshot([], []);
    const edited = buildSnapshot([fn('a.ts', 'f', 1), fn('a.ts', 'h', 9)], []);
    const kinds = analyzeMerge(base, deleted, edited).conflicts.map((c) => c.kind);
    expect(kinds).toContain('delete-vs-edit');
  });

  it('does not call an identical rename on both sides a delete-vs-edit', () => {
    const base = buildSnapshot([fn('lib.ts', 'compute', 1)], []);
    const renamed = () => buildSnapshot([fn('lib.ts', 'calculate', 1)], []);
    expect(analyzeMerge(base, renamed(), renamed()).conflicts).toEqual([]);
  });

  it('reports no conflicts for independent changes', () => {
    const base = buildSnapshot([fn('a.ts', 'f', 1), fn('b.ts', 'g', 1)], []);
    const a = buildSnapshot([fn('a.ts', 'f', 1, { signature: 'f(x)' }), fn('b.ts', 'g', 1)], []);
    const b = buildSnapshot([fn('a.ts', 'f', 1), fn('b.ts', 'g', 1), fn('b.ts', 'k', 7)], []);
    expect(analyzeMerge(base, a, b).conflicts).toEqual([]);
  });
});
