/**
 * A sync after a package.json edit re-opens the files whose imports the edit
 * can move, and the files importing those, not every import in the project.
 *
 * Each case indexes the first tree, edits it, syncs, and compares edges and
 * unresolved references with a full index of the final tree in a folder of
 * its own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';
import { ReferenceResolver } from '../src/resolution';

/** A tree by path; null deletes. */
type Files = Record<string, string | null>;

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

function write(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    const abs = path.join(root, file);
    if (text === null) {
      fs.rmSync(abs, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
}

async function index(files: Files): Promise<{ root: string; graph: CodeGraph }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-package-change-'));
  roots.push(root);
  write(root, files);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { root, graph };
}

function query<T>(root: string, run: (db: ReturnType<DatabaseConnection['getDb']>) => T): T {
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    return run(db.getDb());
  } finally {
    db.close();
  }
}

/** Every edge by its ends' places, and every reference left unresolved. */
function stateOf(root: string): string[] {
  return query(root, (db) => {
    const edges = db.prepare(
      `SELECT e.kind, s.kind AS sk, s.file_path AS sf, s.qualified_name AS sq, s.start_line AS sl,
              t.kind AS tk, t.file_path AS tf, t.qualified_name AS tq, t.start_line AS tl, e.line, e.col, e.metadata
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target`
    ).all();
    const refs = db.prepare('SELECT reference_name, reference_kind, file_path, line, col, status, name_tail FROM unresolved_refs').all();
    return [...edges, ...refs].map((row) => JSON.stringify(row)).sort();
  });
}

/** What the syncs after this re-open: whole languages, and files. */
function spyOnReopens(): { languages: () => number; files: () => string[] } {
  const languages = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
  const inFiles = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesInFiles');
  return {
    languages: () => languages.mock.calls.length,
    files: () => inFiles.mock.calls.flatMap(([, files]) => files).sort(),
  };
}

/**
 * Index `before`, apply `edit`, sync, and hold the graph to a full index of the
 * result. Returns the files re-opened, or 'all'. The edit must move something,
 * or the case shows nothing: `moves` false says it is not meant to.
 */
async function syncEdit(before: Files, edit: Files, moves = true): Promise<string[] | 'all'> {
  const { root, graph } = await index(before);
  const indexed = stateOf(root);
  write(root, edit);
  const reopens = spyOnReopens();
  await graph.sync();
  const reopened = reopens.languages() > 0 ? 'all' : reopens.files();
  vi.restoreAllMocks();
  const after = Object.fromEntries(Object.entries({ ...before, ...edit }).filter(([, text]) => text !== null));
  const synced = stateOf(root);
  expect(synced).toEqual(stateOf((await index(after)).root));
  if (moves) expect(synced).not.toEqual(indexed);
  return reopened;
}

const manifest = (name: string, fields: Record<string, unknown> = {}): string => JSON.stringify({ name, ...fields });

/** Files no edit under test moves: enough that the moved ones are a minority. */
const BYSTANDERS: Files = Object.fromEntries(
  Array.from({ length: 10 }, (_, i) => [`other/f${i}.ts`, `export function other${i}() { return ${i}; }\n`])
);

const CORE_ENTRIES = { '.': './src/index.ts' };

/** A workspace whose `@acme/core` declares its root entry only, imported by it and by a path it does not declare. */
const WORKSPACE: Files = {
  ...BYSTANDERS,
  'package.json': manifest('repo', { workspaces: ['packages/*', 'apps/*'] }),
  'packages/core/package.json': manifest('@acme/core', { exports: CORE_ENTRIES }),
  'packages/core/src/index.ts': 'export function coreFn() { return 1; }\n',
  'packages/core/src/goals/index.ts': 'export function goalFn() { return 2; }\n',
  'apps/web/package.json': manifest('@acme/web', { dependencies: { '@acme/core': 'workspace:*' } }),
  'apps/web/main.ts': "import { coreFn } from '@acme/core';\nexport const run = () => coreFn();\n",
  'apps/web/goals.ts': "import { goalFn } from '@acme/core/goals';\nexport const plan = () => goalFn();\n",
};

const CORE_WITH_GOALS = manifest('@acme/core', { exports: { ...CORE_ENTRIES, './goals': './src/goals/index.ts' } });

describe('a sync after an edit to what a package declares', () => {
  it('re-opens the imports of an added entry, not the other imports of the package', async () => {
    expect(await syncEdit(WORKSPACE, { 'packages/core/package.json': CORE_WITH_GOALS })).toEqual(['apps/web/goals.ts']);
  }, 120_000);

  it('re-opens the files that read an added entry through a barrel', async () => {
    const files = {
      ...WORKSPACE,
      'apps/web/barrel.ts': "export * from '@acme/core/goals';\n",
      'apps/web/page.ts': "import { goalFn } from './barrel';\nexport const page = () => goalFn();\n",
    };
    expect(await syncEdit(files, { 'packages/core/package.json': CORE_WITH_GOALS }))
      .toEqual(['apps/web/barrel.ts', 'apps/web/goals.ts', 'apps/web/page.ts']);
  }, 120_000);

  it('re-opens a file that loads an added entry by require()', async () => {
    const files = { ...WORKSPACE, 'apps/web/goals.ts': "const { goalFn } = require('@acme/core/goals');\nexport const plan = () => goalFn();\n" };
    expect(await syncEdit(files, { 'packages/core/package.json': CORE_WITH_GOALS })).toEqual(['apps/web/goals.ts']);
  }, 120_000);

  it('re-opens a route that loads an added entry by import()', async () => {
    const { 'apps/web/goals.ts': _, ...files } = {
      ...WORKSPACE,
      'apps/web/package.json': manifest('@acme/web', { dependencies: { '@acme/core': 'workspace:*', react: '18', 'react-router-dom': '6' } }),
      'packages/core/src/goals/index.tsx': 'export default function Goals() { return <p>1</p>; }\n',
      'packages/core/src/goals/index.ts': null,
      'apps/web/routes.tsx': [
        "import { lazy } from 'react';",
        "import { createBrowserRouter } from 'react-router-dom';",
        "const Page = lazy(() => import('@acme/core/goals'));",
        "export const router = createBrowserRouter([{ path: '/goals', element: <Page /> }]);",
        '',
      ].join('\n'),
    };
    const next = manifest('@acme/core', { exports: { ...CORE_ENTRIES, './goals': './src/goals/index.tsx' } });
    expect(await syncEdit(files, { 'packages/core/package.json': next })).toEqual(['apps/web/routes.tsx']);
  }, 120_000);

  it('follows a pattern entry that gives way to an exact one', async () => {
    const files = {
      ...WORKSPACE,
      'packages/core/package.json': manifest('@acme/core', { exports: { ...CORE_ENTRIES, './*': './src/*/index.ts' } }),
      'packages/core/src/next.ts': 'export function goalFn() { return 3; }\n',
    };
    const next = manifest('@acme/core', { exports: { ...CORE_ENTRIES, './*': './src/*/index.ts', './goals': './src/next.ts' } });
    expect(await syncEdit(files, { 'packages/core/package.json': next })).toEqual(['apps/web/goals.ts']);
  }, 120_000);

  it('follows the first of two patterns that match alike, retargeted or moved to second place', async () => {
    const core = (...patterns: Array<[string, string]>): string =>
      manifest('@acme/core', { exports: { ...CORE_ENTRIES, ...Object.fromEntries(patterns) } });
    const files = {
      ...WORKSPACE,
      'packages/core/package.json': core(['./*.js', './src/*/index.ts'], ['./*', './lib/*.ts']),
      'packages/core/src/goals/next.ts': 'export function goalFn() { return 3; }\n',
      'packages/core/lib/goals.js.ts': 'export function goalFn() { return 4; }\n',
      'apps/web/goals.ts': "import { goalFn } from '@acme/core/goals.js';\nexport const plan = () => goalFn();\n",
    };
    for (const next of [
      core(['./*.js', './src/*/next.ts'], ['./*', './lib/*.ts']),
      core(['./*', './lib/*.ts'], ['./*.js', './src/*/index.ts']),
    ]) expect(await syncEdit(files, { 'packages/core/package.json': next })).toEqual(['apps/web/goals.ts']);
  }, 120_000);

  it("follows a member's moved `main`", async () => {
    const files = {
      ...WORKSPACE,
      'packages/core/package.json': manifest('@acme/core', { main: './src/index.ts' }),
      'packages/core/src/next.ts': 'export function coreFn() { return 4; }\n',
    };
    expect(await syncEdit(files, { 'packages/core/package.json': manifest('@acme/core', { main: './src/next.ts' }) }))
      .toEqual(['apps/web/main.ts']);
  }, 120_000);

  it('re-opens nothing for a version bump, a script or a reordered list', async () => {
    const web = { dependencies: { left: '^1.0.0', right: '^1.0.0' } };
    const files = { ...WORKSPACE, 'apps/web/package.json': manifest('@acme/web', web) };
    expect(await syncEdit(files, {
      'packages/core/package.json': manifest('@acme/core', { version: '2.0.0', exports: CORE_ENTRIES, scripts: { test: 'x' } }),
      'apps/web/package.json': manifest('@acme/web', { dependencies: { right: '^2.0.0', left: '^1.0.0' } }),
    }, false)).toEqual([]);
  }, 120_000);
});

describe('a sync after a package came, went or moved', () => {
  it('a member taken off the workspace list and deleted', async () => {
    const files: Files = {
      ...WORKSPACE,
      'package.json': manifest('repo', { workspaces: ['packages/*', 'apps/*', 'tools/gen'] }),
      'tools/gen/package.json': manifest('gen'),
      'tools/gen/index.ts': 'export function gen() { return 1; }\n',
      'apps/web/gen.ts': "import { gen } from 'gen';\nexport const g = () => gen();\n",
    };
    expect(await syncEdit(files, {
      'package.json': WORKSPACE['package.json']!, 'tools/gen/package.json': null, 'tools/gen/index.ts': null,
    })).toEqual(['apps/web/gen.ts']);
  }, 120_000);

  it('a member renamed, with one importer following and one left behind', async () => {
    const files = { ...WORKSPACE, 'apps/web/ahead.ts': "import { coreFn } from '@acme/kernel';\nexport const ahead = () => coreFn();\n" };
    const reopened = await syncEdit(files, { 'packages/core/package.json': manifest('@acme/kernel', { exports: CORE_ENTRIES }) });
    expect(reopened).toEqual(['apps/web/ahead.ts', 'apps/web/goals.ts', 'apps/web/main.ts']);
  }, 120_000);

  it("a path dependency pointed at another folder, for the files under its manifest only", async () => {
    const files: Files = {
      ...BYSTANDERS,
      'lib1/u.ts': 'export function foo() { return 1; }\n',
      'lib2/u.ts': 'export function foo() { return 2; }\n',
      'a/package.json': manifest('a', { dependencies: { shared: 'file:../lib1' } }),
      'a/x.ts': "import { foo } from 'shared/u';\nexport const x = () => foo();\n",
      'b/package.json': manifest('b', { dependencies: { shared: 'file:../lib1' } }),
      'b/y.ts': "import { foo } from 'shared/u';\nexport const y = () => foo();\n",
    };
    expect(await syncEdit(files, { 'a/package.json': manifest('a', { dependencies: { shared: 'file:../lib2' } }) })).toEqual(['a/x.ts']);
  }, 120_000);

  it('a moved entry of a path dependency, for the files under the manifest that has it', async () => {
    const files: Files = {
      ...BYSTANDERS,
      'lib/package.json': manifest('lib', { main: './one.ts' }),
      'lib/one.ts': 'export function foo() { return 1; }\n',
      'lib/two.ts': 'export function foo() { return 2; }\n',
      'a/package.json': manifest('a', { dependencies: { shared: 'file:../lib' } }),
      'a/x.ts': "import { foo } from 'shared';\nexport const x = () => foo();\n",
      'b/y.ts': "import { foo } from 'shared';\nexport const y = () => foo();\n",
    };
    expect(await syncEdit(files, { 'lib/package.json': manifest('lib', { main: './two.ts' }) })).toEqual(['a/x.ts']);
  }, 120_000);

  it("an ohpm module's moved `main`", async () => {
    const module = (main: string): string => `{ "name": "data", "main": "${main}" }`;
    const files: Files = {
      ...BYSTANDERS,
      'core/data/oh-package.json5': module('Index.ets'),
      'core/data/Index.ets': 'export class Cart { total(): number { return 1; } }\n',
      'core/data/Next.ets': 'export class Cart { total(): number { return 2; } }\n',
      'feature/oh-package.json5': '{ "name": "feature", "dependencies": { "data": "file:../core/data" } }',
      'feature/View.ets': "import { Cart } from 'data';\nexport function view(): Cart { return new Cart(); }\n",
    };
    expect(await syncEdit(files, { 'core/data/oh-package.json5': module('Next.ets') })).toEqual(['feature/View.ets']);
  }, 120_000);

  it.each([
    ['a package', { name: '@acme/core', main: './src/index.ts' }],
    ['nothing but its `main`', { main: './src/index.ts' }],
  ])('a folder imported by its path that gets a manifest naming %s', async (_what, fields) => {
    const files: Files = {
      ...WORKSPACE,
      'packages/core/package.json': null,
      'other/namesake.ts': 'export function coreFn() { return 9; }\n',
      'apps/web/rel.ts': "import { coreFn } from '../../packages/core';\nexport const rel = () => coreFn();\n",
    };
    expect(await syncEdit(files, { 'packages/core/package.json': JSON.stringify(fields) })).toContain('apps/web/rel.ts');
  }, 120_000);

  it('a folder that becomes a workspace root of its own', async () => {
    const files: Files = {
      ...WORKSPACE,
      'inner/package.json': manifest('inner'),
      'inner/x.ts': "import { coreFn } from '@acme/core';\nexport const x = () => coreFn();\n",
      'inner/y.ts': 'export const y = 1;\n',
    };
    expect(await syncEdit(files, { 'inner/package.json': manifest('inner', { workspaces: ['p/*'] }) })).toEqual(['inner/x.ts', 'inner/y.ts']);
  }, 120_000);
});

describe('a sync after an edit to a dependency list', () => {
  /** `ui` is a folder of the project by `baseUrl`, until a manifest says it is a package. */
  const BY_BASE_URL: Files = {
    ...BYSTANDERS,
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
    'package.json': manifest('repo'),
    'src/ui/button.ts': 'export function button() { return 1; }\n',
    'src/app.ts': "import { button } from 'ui/button';\nexport const app = () => button();\n",
    'src/other.ts': "import { helper } from 'helpers';\nexport const o = () => helper();\n",
  };
  const withUi = manifest('repo', { dependencies: { ui: '^1.0.0' } });

  it('a package listed: its imports leave the project', async () => {
    expect(await syncEdit(BY_BASE_URL, { 'package.json': withUi })).toEqual(['src/app.ts']);
  }, 120_000);

  it('a package dropped: its imports are the project\'s again', async () => {
    expect(await syncEdit({ ...BY_BASE_URL, 'package.json': withUi }, { 'package.json': manifest('repo') })).toEqual(['src/app.ts']);
  }, 120_000);

  it('a package listed by a nested manifest: the imports under it', async () => {
    const files = { ...BY_BASE_URL, 'src/in/package.json': manifest('in'), 'src/in/x.ts': BY_BASE_URL['src/app.ts']! };
    expect(await syncEdit(files, { 'src/in/package.json': manifest('in', { dependencies: { ui: '^1.0.0' } }) })).toEqual(['src/in/x.ts']);
  }, 120_000);

  it("a package taken from the repository: its imports are the project's", async () => {
    const local = manifest('repo', { dependencies: { ui: 'workspace:*' } });
    expect(await syncEdit({ ...BY_BASE_URL, 'package.json': withUi }, { 'package.json': local })).toEqual(['src/app.ts']);
  }, 120_000);

  it('a package listed by a manifest deeper than the walk for manifests goes', async () => {
    const dir = 'src/a/b/c/d/e/f';
    const files = { ...BY_BASE_URL, [`${dir}/package.json`]: manifest('deep'), [`${dir}/x.ts`]: BY_BASE_URL['src/app.ts']! };
    expect(await syncEdit(files, { [`${dir}/package.json`]: manifest('deep', { dependencies: { ui: '^1.0.0' } }) })).toEqual([`${dir}/x.ts`]);
  }, 120_000);

  it('a manifest that loses its byte order mark', async () => {
    expect(await syncEdit({ ...BY_BASE_URL, 'package.json': `\uFEFF${withUi}` }, { 'package.json': withUi })).toEqual(['src/app.ts']);
  }, 120_000);

  it('a package listed while the index was being built', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-package-change-'));
    roots.push(root);
    write(root, BY_BASE_URL);
    const chained = vi.spyOn(ReferenceResolver.prototype, 'resolveChainedCallsViaConformance').mockImplementationOnce(async function (this: ReferenceResolver) {
      write(root, { 'package.json': withUi });
      return this.resolveChainedCallsViaConformance();
    });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    expect(chained).toHaveBeenCalled();
    await graph.sync();
    expect(stateOf(root)).toEqual(stateOf((await index({ ...BY_BASE_URL, 'package.json': withUi })).root));
  }, 120_000);

  const KIT_APP = (dev: Record<string, string>): string => manifest('app', { devDependencies: { svelte: '^4.0.0', ...dev } });
  const LAYOUT: Files = {
    ...BYSTANDERS,
    'package.json': KIT_APP({}),
    'src/routes/+layout.svelte': '<script>\n  import { goto } from "$app/navigation";\n  function out() { goto("/login"); }\n</script>\n',
    'src/routes/login/+page.svelte': '<h1>login</h1>\n',
  };
  const WITH_KIT: Files = { 'package.json': KIT_APP({ '@sveltejs/kit': '^2.0.0' }) };

  it.each([
    ['listed', LAYOUT, WITH_KIT],
    ['dropped', { ...LAYOUT, ...WITH_KIT }, { 'package.json': KIT_APP({}) }],
  ])('a framework %s while the graph stays open: the calls it links', async (_what, before, edit) => {
    expect(await syncEdit(before, edit)).toEqual(['src/routes/+layout.svelte']);
  }, 120_000);

  it('a framework another process synced: a later sync here keeps its links', async () => {
    const { root, graph } = await index(LAYOUT);
    write(root, WITH_KIT);
    const other = await CodeGraph.open(root);
    graphs.push(other);
    await other.sync();
    const config = { 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }) };
    write(root, config);
    await graph.sync();
    expect(stateOf(root)).toEqual(stateOf((await index({ ...LAYOUT, ...WITH_KIT, ...config })).root));
  }, 120_000);

  it('an auto-importing framework listed: every file under the manifest', async () => {
    const files: Files = {
      ...BYSTANDERS,
      'app/package.json': manifest('app'),
      'app/utils/parse.ts': 'export function parseInt(s: string) { return Number(s); }\n',
      'app/page.ts': "import { x } from './x';\nexport const page = () => parseInt(x);\n",
      'app/x.ts': "export const x = '1';\n",
    };
    expect(await syncEdit(files, { 'app/package.json': manifest('app', { devDependencies: { nuxt: '^3.0.0' } }) }))
      .toEqual(['app/page.ts', 'app/utils/parse.ts', 'app/x.ts']);
  }, 120_000);

  const DECLARING: Files = {
    ...BYSTANDERS,
    'types/package.json': manifest('types'),
    'types/mammoth.d.ts': "declare module 'mammoth' {\n  export function convert(): string;\n}\n",
    'app/package.json': manifest('app'),
    'app/doc.ts': "import { convert } from 'mammoth';\nexport const doc = () => convert();\n",
  };

  it('a package whose `declare module` its dependents read', async () => {
    expect(await syncEdit(DECLARING, { 'app/package.json': manifest('app', { dependencies: { types: '*' } }) })).toEqual(['app/doc.ts']);
  }, 120_000);

  it('a folder that becomes a package, and no longer reads by the dependencies above it', async () => {
    const files = { ...DECLARING, 'package.json': manifest('repo', { dependencies: { types: '*' } }), 'app/package.json': null };
    expect(await syncEdit(files, { 'app/package.json': manifest('app') })).toEqual(['app/doc.ts']);
  }, 120_000);

  it.each([
    ['with a name only', manifest('repo', { dependencies: { types: '*' } }), manifest('app')],
    ['with dependencies', manifest('repo'), manifest('app', { dependencies: { types: '*' } })],
  ])('a manifest %s that loses its byte order mark makes its folder a package', async (_what, root, app) => {
    const files = { ...DECLARING, 'package.json': root, 'app/package.json': `\uFEFF${app}` };
    expect(await syncEdit(files, { 'app/package.json': app })).toEqual(['app/doc.ts']);
  }, 120_000);

  it.each(['kit', 'ui-kit'])('a package renamed: files elsewhere no longer take a copy installed as %s for the project\'s', async (as) => {
    const files: Files = {
      ...BYSTANDERS,
      '.gitignore': 'node_modules\n',
      [`node_modules/${as}/package.json`]: manifest('kit'),
      [`node_modules/${as}/index.js`]: 'exports.button = () => 1;\n',
      // Of no file the index holds: its name is not one of the project's packages.
      'docs/sample/package.json': manifest('kit'),
      'libs/kit/package.json': manifest('kit'),
      'libs/kit/button.ts': 'export function button() { return 1; }\n',
      'app/x.ts': `import { button } from '${as}';\nexport const x = () => button();\n`,
    };
    expect(await syncEdit(files, { 'libs/kit/package.json': manifest('kit-next') })).toEqual(['app/x.ts']);
  }, 120_000);

  it('everything, when the package that keeps a `declare module` goes', async () => {
    expect(await syncEdit(DECLARING, { 'types/package.json': null })).toBe('all');
  }, 120_000);
});

describe('a package named like an installed one, by which its imports are the project\'s', () => {
  const INSTALLED: Files = {
    ...BYSTANDERS,
    '.gitignore': 'node_modules\n',
    'node_modules/kit/package.json': manifest('kit'),
    'node_modules/kit/index.js': 'exports.button = () => 1;\n',
    'src/button.ts': 'export function button() { return 1; }\n',
    'app/x.ts': "import { button } from 'kit';\nexport const x = () => button();\n",
  };

  it('is renamed, deeper than the walk for manifests goes and above Python files only', async () => {
    const dir = 'tools/a/b/c/d/e/f';
    const files = { ...INSTALLED, [`${dir}/package.json`]: manifest('kit'), [`${dir}/tool.py`]: 'def tool():\n    return 1\n' };
    expect(await syncEdit(files, { [`${dir}/package.json`]: manifest('kit-next') })).toEqual(['app/x.ts']);
  }, 120_000);

  it.each([['loses its last indexed file', true], ['gets its first indexed file', false]])('%s', async (_what, there) => {
    const only = 'export const only = 1;\n';
    const files = { ...INSTALLED, 'libs/kit/package.json': manifest('kit'), 'libs/kit/only.ts': there ? only : null };
    expect(await syncEdit(files, { 'libs/kit/only.ts': there ? null : only })).toEqual(['app/x.ts']);
  }, 120_000);

  it.each<[string, Files, Files]>([
    ['gets its first file, its manifest naming nothing', { 'libs/kit/package.json': '{"type":"module"}' }, { 'libs/kit/only.ts': 'export const only = 1;\n' }],
    ['is renamed above no indexed file', { 'docs/kit/package.json': manifest('kit') }, { 'docs/kit/package.json': manifest('kit-next') }],
  ])('%s: no import is looked at', async (_what, files, edit) => {
    const { root, graph } = await index({ ...INSTALLED, ...files });
    write(root, edit);
    const importers = vi.spyOn(QueryBuilder.prototype, 'getImportSpecifiers');
    const reopens = spyOnReopens();
    await graph.sync();
    expect([reopens.languages(), reopens.files(), importers.mock.calls.length]).toEqual([0, [], 0]);
  }, 120_000);
});

describe('an index that does not say what its packages were', () => {
  const metadata = (root: string, key: string, value: string | null): void => query(root, (db) => {
    if (value === null) db.prepare('DELETE FROM project_metadata WHERE key = ?').run(key);
    else db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(value, key);
  });

  it('from an older release: re-opens nothing by itself, everything on the first edit, and a part from then on', async () => {
    const { root, graph } = await index(WORKSPACE);
    metadata(root, 'js_package_record', null);
    write(root, { 'packages/core/package.json': CORE_WITH_GOALS });
    let reopens = spyOnReopens();
    await graph.sync();
    expect(reopens.languages()).toBeGreaterThan(0);
    vi.restoreAllMocks();

    metadata(root, 'js_package_record', null);
    reopens = spyOnReopens();
    await graph.sync();
    expect([reopens.languages(), reopens.files()]).toEqual([0, []]);

    write(root, { 'packages/core/package.json': manifest('@acme/core', { exports: CORE_ENTRIES }) });
    await graph.sync();
    expect([reopens.languages(), reopens.files()]).toEqual([0, ['apps/web/goals.ts']]);
    vi.restoreAllMocks();
    expect(stateOf(root)).toEqual(stateOf((await index(WORKSPACE)).root));
  }, 120_000);

  it('from an older release that synced after this one: the record is not taken for what it resolved by', async () => {
    const { root, graph } = await index(WORKSPACE);
    // It moves the digest and leaves the record.
    metadata(root, 'js_workspace_fingerprint', 'moved');
    write(root, { 'packages/core/package.json': CORE_WITH_GOALS });
    const reopens = spyOnReopens();
    await graph.sync();
    expect(reopens.languages()).toBeGreaterThan(0);
  }, 120_000);

  it('a later process follows an edit too', async () => {
    const { root, graph } = await index(WORKSPACE);
    graph.close();
    graphs = [];
    write(root, { 'packages/core/package.json': CORE_WITH_GOALS });
    const reopened = await CodeGraph.open(root);
    graphs.push(reopened);
    const reopens = spyOnReopens();
    await reopened.sync();
    expect([reopens.languages(), reopens.files()]).toEqual([0, ['apps/web/goals.ts']]);
    vi.restoreAllMocks();
    expect(stateOf(root)).toEqual(stateOf((await index({ ...WORKSPACE, 'packages/core/package.json': CORE_WITH_GOALS })).root));
  }, 120_000);
});
