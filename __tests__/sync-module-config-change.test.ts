/**
 * A sync follows a change to the files import resolution is configured by
 * (#2977): `tsconfig.json` / `jsconfig.json` `paths` and `baseUrl`, their
 * `extends` chain, a `go.mod` module path, Cargo manifests, a
 * `compile_commands.json`, and the PHP `webRoot` of a `codegraph.json`
 * (#3298). The resolver read them once and
 * kept the maps for its lifetime, and the watcher follows source files only,
 * so an edit kept resolving imports by the old mapping — in the same process,
 * and in later ones too, since a sync re-resolves only the changed files.
 *
 * Each case indexes the first tree, edits it, syncs, and compares edges and
 * unresolved references with a full index of the final tree in a folder of
 * its own.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { aliasConfigReach, type ModuleConfigSnapshot } from '../src/resolution';
import { ExtractionOrchestrator } from '../src/extraction';

type Files = Record<string, string>;

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-module-config-'));
  roots.push(root);
  return root;
}

function write(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

async function index(root: string): Promise<CodeGraph> {
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

/** Every edge by its ends' natural keys, and every reference left unresolved. */
function stateOf(root: string, graph: CodeGraph): string[] {
  const keys = new Map(
    graph.getFiles()
      .flatMap((file) => graph.getNodesInFile(file.path))
      .map((n) => [n.id, `${n.kind} ${n.filePath}:${n.qualifiedName}:${n.startLine}`] as const)
  );
  const edges = graph.getOutgoingEdgesFrom([...keys.keys()])
    .map((e) => `${e.kind} ${keys.get(e.source)} -> ${keys.get(e.target) ?? e.target} @${e.line}:${e.column} ${JSON.stringify(e.metadata ?? {})}`);
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    const refs = (db.getDb()
      .prepare('SELECT reference_name, reference_kind, file_path, line, col, status, name_tail FROM unresolved_refs')
      .all() as Array<Record<string, unknown>>)
      .map((r) => `ref ${r.file_path}:${r.line}:${r.col} ${r.reference_kind} ${r.reference_name} ${r.status} ${r.name_tail}`);
    return [...edges, ...refs].sort();
  } finally {
    db.close();
  }
}

/** The files the calls written in `caller` land in. */
function callTargets(graph: CodeGraph, caller: string): string[] {
  const node = graph.getNodesByQualifiedName(caller)[0]!;
  return graph.getOutgoingEdges(node.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => `${graph.getNode(e.target)!.filePath}::${graph.getNode(e.target)!.qualifiedName}`)
    .sort();
}

const tsconfig = (target: string): string =>
  JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': [`${target}/*`] } } });

const TS_BEFORE: Files = {
  'package.json': JSON.stringify({ name: 'app' }),
  'tsconfig.json': tsconfig('lib1'),
  'lib1/u.ts': 'export function foo() { return 1; }\n',
  'lib2/u.ts': 'export function foo() { return 2; }\n',
  'c.ts': "import { foo } from '@lib/u';\nexport function bar() { return foo(); }\n",
};

const GO_BEFORE: Files = {
  'go.mod': 'module example.com/app\n\ngo 1.22\n',
  'util/u.go': 'package util\n\nfunc Foo() int { return 1 }\n',
  'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc run() int { return util.Foo() }\n',
};

const cargoMember = (name: string): Files => ({
  [`${name}/Cargo.toml`]: `[package]\nname = "${name}"\nversion = "0.1.0"\n`,
  [`${name}/src/lib.rs`]: 'pub fn run() {}\npub struct Thing;\n',
});

const CARGO_BEFORE: Files = {
  'Cargo.toml': '[workspace]\nmembers = ["a"]\n',
  'a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"\n\n[dependencies]\nb = { path = "../b" }\n',
  'a/src/lib.rs': 'use b::Thing;\npub fn go() { b::run(); let _t = Thing; }\n',
  ...cargoMember('b'),
};

const compileDb = (root: string, dir: string): string =>
  JSON.stringify([{ directory: root, file: 'src/a.c', command: `cc -I${dir} -c src/a.c` }]);

const C_BEFORE: Files = {
  'third/foo.h': 'int third_fn(void);\n',
  'other/foo.h': 'int other_fn(void);\n',
  'src/a.c': '#include "foo.h"\nint use(void) { return 1; }\n',
};

/** What the first `#include` of `file` names. */
function includeTarget(graph: CodeGraph, file: string): string[] {
  return graph.getNodesInFile(file).filter((n) => n.kind === 'file')
    .flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'imports')
    .map((e) => graph.getNode(e.target)!.filePath);
}

/** A site whose server serves public/, with a file of the same name at the project root. */
const PHP_SITE: Files = {
  'public/index.php': "<?php\nrequire_once $_SERVER['DOCUMENT_ROOT'] . '/config.php';\n",
  'public/config.php': '<?php\nfunction public_config() {}\n',
  'config.php': '<?php\nfunction private_config() {}\n',
};

/** A page that includes three files from the web root, which settle it once all three exist. */
const PHP_THREE_INCLUDES = [
  '<?php',
  "require $_SERVER['DOCUMENT_ROOT'] . '/lib/a.php';",
  "require $_SERVER['DOCUMENT_ROOT'] . '/lib/b.php';",
  "require $_SERVER['DOCUMENT_ROOT'] . '/lib/c.php';",
  '',
].join('\n');

/** The files a PHP file's includes link to. */
function phpIncludeTargets(graph: CodeGraph, file: string): string[] {
  return graph.getNodesInFile(file)
    .flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'imports' && graph.getNode(e.target)?.kind === 'file')
    .map((e) => graph.getNode(e.target)!.filePath)
    .sort();
}

/** What a full index of C_BEFORE holds under a compile database naming `dir`, which names the folder it's in. */
async function fullIndexWithDb(dir: string): Promise<string[]> {
  const root = tempRoot();
  write(root, { ...C_BEFORE, 'compile_commands.json': compileDb(root, dir) });
  return stateOf(root, await index(root));
}

/** Index `before`, write `after` over it, sync; return the graph and what a full index of the final tree holds. */
async function syncEdit(before: Files, after: Files): Promise<{ root: string; graph: CodeGraph; full: string[] }> {
  const root = tempRoot();
  write(root, before);
  const graph = await index(root);
  write(root, after);
  await graph.sync();
  const fullRoot = tempRoot();
  write(fullRoot, { ...before, ...after });
  return { root, graph, full: stateOf(fullRoot, await index(fullRoot)) };
}

describe('a sync follows a module-config change (#2977)', () => {
  it('tsconfig paths retargeted, the importer untouched', async () => {
    const { root, graph, full } = await syncEdit(TS_BEFORE, { 'tsconfig.json': tsconfig('lib2') });
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
    expect(graph.getPendingReferenceCount()).toBe(0);
  }, 120_000);

  it('tsconfig paths retargeted and the importer touched, as the issue did', async () => {
    const { root, graph, full } = await syncEdit(TS_BEFORE, {
      'tsconfig.json': tsconfig('lib2'),
      'c.ts': "import { foo } from '@lib/u';\nexport function bar() { return foo() + 0; }\n",
    });
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it("a folder's package.json main retargeted, the importer untouched (#2964)", async () => {
    const before: Files = {
      'lib/package.json': JSON.stringify({ main: 'a.js' }),
      'lib/a.js': 'function a () { return 1 }\nmodule.exports = a\n',
      'lib/b.js': 'function b () { return 2 }\nmodule.exports = b\n',
      'app.js': "const lib = require('./lib')\nfunction go () { return lib() }\n",
    };
    const { root, graph, full } = await syncEdit(before, { 'lib/package.json': JSON.stringify({ main: 'b.js' }) });
    expect(callTargets(graph, 'go')).toEqual(['lib/b.js::b']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a mapping declared in the extends chain', async () => {
    const before: Files = {
      ...TS_BEFORE,
      'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json', compilerOptions: { strict: true } }),
      'tsconfig.base.json': tsconfig('lib1'),
    };
    const { root, graph, full } = await syncEdit(before, { 'tsconfig.base.json': tsconfig('lib2') });
    expect(callTargets(graph, 'bar')).toEqual(['lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('tracks the inherited alias configs read by resolver workers', async () => {
    const before: Files = {};
    for (let i = 0; i < 4; i++) {
      const dir = `packages/pkg${i}`;
      before[`${dir}/package.json`] = JSON.stringify({ name: `pkg${i}` });
      before[`${dir}/tsconfig.json`] = i === 0 ? JSON.stringify({ extends: './config/tsconfig.base.json' }) : tsconfig('lib1');
      before[`${dir}/lib1/u.ts`] = `export function foo${i}() { return 1; }\n`;
      before[`${dir}/second-lib/u.ts`] = `export function foo${i}() { return 2; }\n`;
      before[`${dir}/c.ts`] = `import { foo${i} } from '@lib/u';\n` + Array.from({ length: 260 }, (_, j) =>
        `export function caller${i}_${j}() { return foo${i}(); }\n`).join('');
    }
    const parent = 'packages/pkg0/config/tsconfig.base.json';
    before[parent] = tsconfig('../lib1');
    const serialRoot = tempRoot();
    const pooledRoot = tempRoot();
    write(serialRoot, before);
    write(pooledRoot, before);

    // The built engine can start the real resolver-worker.js threads.
    const { default: BuiltGraph }: typeof import('../src/index') = require('../dist/index.js');
    const { ResolverPool }: typeof import('../src/resolution/resolver-pool') = require('../dist/resolution/resolver-pool.js');
    const resolveBatch = ResolverPool.prototype.resolveBatch;
    const callerFile = 'packages/pkg0/c.ts';
    let recycledAfterImport = false;
    let resolvedCallAfterRecycle = false;
    const batches = vi.spyOn(ResolverPool.prototype, 'resolveBatch').mockImplementation(async function (this: InstanceType<typeof ResolverPool>, refs) {
      const result = await resolveBatch.call(this, refs);
      for (const { original } of result.resolved) {
        if (original.filePath !== callerFile) continue;
        if (original.referenceKind === 'imports' && !recycledAfterImport) {
          // This prerequisites batch has finished and the next is not queued.
          await this.recycleWorkers();
          recycledAfterImport = true;
        }
        if (original.referenceKind === 'calls' && recycledAfterImport) resolvedCallAfterRecycle = true;
      }
      return result;
    });
    // Fan out the small prerequisites batch as well as the calls, so the
    // coordinator does not read these aliases while resolving the imports.
    const worthParallel = vi.spyOn(ResolverPool, 'worthParallel').mockReturnValue(true);
    try {
      vi.stubEnv('CODEGRAPH_NO_PARALLEL_RESOLVE', '1');
      const serial = await BuiltGraph.init(serialRoot, { index: true });
      graphs.push(serial);
      expect(batches).not.toHaveBeenCalled();

      vi.stubEnv('CODEGRAPH_NO_PARALLEL_RESOLVE', '');
      vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '0');
      vi.stubEnv('CODEGRAPH_RESOLVE_WORKERS', '2');
      const pooled = await BuiltGraph.init(pooledRoot, { index: true });
      graphs.push(pooled);
      expect(recycledAfterImport).toBe(true);
      expect(resolvedCallAfterRecycle).toBe(true);
      expect(callTargets(pooled, 'caller0_0')).toEqual(['packages/pkg0/lib1/u.ts::foo0']);

      const snapshotKeys = (root: string): string[] => {
        const db = DatabaseConnection.open(getDatabasePath(root));
        try {
          const stored = db.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string };
          return Object.keys(JSON.parse(stored.value)).sort();
        } finally {
          db.close();
        }
      };
      const serialKeys = snapshotKeys(serialRoot);
      expect(serialKeys).toContain(parent);
      expect.soft(snapshotKeys(pooledRoot)).toEqual(serialKeys);

      write(pooledRoot, { [parent]: tsconfig('../second-lib') });
      await pooled.sync();
      expect(callTargets(pooled, 'caller0_0')).toEqual(['packages/pkg0/second-lib/u.ts::foo0']);
    } finally {
      worthParallel.mockRestore();
      batches.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it('a go.mod module path renamed, with the imports written for it', async () => {
    const { root, graph, full } = await syncEdit(GO_BEFORE, {
      'go.mod': 'module example.com/other\n\ngo 1.22\n',
      'main.go': 'package main\n\nimport "example.com/other/util"\n\nfunc run() int { return util.Foo() }\n',
    });
    expect(callTargets(graph, 'run')).toEqual(['util/u.go::Foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a Cargo workspace gains a member, the importer untouched', async () => {
    const { root, graph, full } = await syncEdit(CARGO_BEFORE, { 'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n' });
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a crate appears under a `crates/*` member, which no manifest the index knows says', async () => {
    const before: Files = {
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"\n',
      'crates/a/src/lib.rs': 'use b::Thing;\npub fn go() { b::run(); let _t = Thing; }\n',
    };
    const { root, graph, full } = await syncEdit(before, {
      'crates/b/Cargo.toml': '[package]\nname = "b"\nversion = "0.1.0"\n',
      'crates/b/src/lib.rs': 'pub fn run() {}\npub struct Thing;\n',
    });
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a member crate is renamed in its manifest, with the imports written for it', async () => {
    const { root, graph, full } = await syncEdit({ ...CARGO_BEFORE, 'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n' }, {
      'b/Cargo.toml': '[package]\nname = "c"\nversion = "0.1.0"\n',
      'a/Cargo.toml': '[package]\nname = "a"\nversion = "0.1.0"\n\n[dependencies]\nc = { path = "../b" }\n',
      'a/src/lib.rs': 'use c::Thing;\npub fn go() { c::run(); let _t = Thing; }\n',
    });
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a compile database appears, the source untouched', async () => {
    const root = tempRoot();
    write(root, C_BEFORE);
    const graph = await index(root);
    write(root, { 'compile_commands.json': compileDb(root, 'third') });
    await graph.sync();
    expect(includeTarget(graph, 'src/a.c')).toEqual(['third/foo.h']);
    expect(stateOf(root, graph)).toEqual(await fullIndexWithDb('third'));
  }, 120_000);

  it('a compile database names another include directory, the source untouched', async () => {
    const root = tempRoot();
    write(root, { ...C_BEFORE, 'compile_commands.json': compileDb(root, 'third') });
    const graph = await index(root);
    expect(includeTarget(graph, 'src/a.c')).toEqual(['third/foo.h']);
    write(root, { 'compile_commands.json': compileDb(root, 'other') });
    await graph.sync();
    expect(includeTarget(graph, 'src/a.c')).toEqual(['other/foo.h']);
    expect(stateOf(root, graph)).toEqual(await fullIndexWithDb('other'));
  }, 120_000);

  it("a codegraph.json webRoot appears, the PHP untouched (#3298)", async () => {
    const { root, graph, full } = await syncEdit(PHP_SITE, { 'codegraph.json': JSON.stringify({ webRoot: 'public' }) });
    expect(phpIncludeTargets(graph, 'public/index.php')).toEqual(['public/config.php']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a webRoot moves to the project root, then goes away', async () => {
    const { root, graph, full } = await syncEdit(
      { ...PHP_SITE, 'codegraph.json': JSON.stringify({ webRoot: 'public' }) },
      { 'codegraph.json': JSON.stringify({ webRoot: '.' }) }
    );
    expect(phpIncludeTargets(graph, 'public/index.php')).toEqual(['config.php']);
    expect(stateOf(root, graph)).toEqual(full);
    write(root, { 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/'] }) });
    await graph.sync();
    expect(phpIncludeTargets(graph, 'public/index.php')).toEqual([]);
    const fullRoot = tempRoot();
    write(fullRoot, { ...PHP_SITE, 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/'] }) });
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('the web root the includes show appears when a sync adds the third file that settles it, and goes with it', async () => {
    const before: Files = { 'index.php': PHP_THREE_INCLUDES, 'lib/a.php': '<?php\nfunction a() {}\n', 'lib/b.php': '<?php\nfunction b() {}\n' };
    const { root, graph, full } = await syncEdit(before, { 'lib/c.php': '<?php\nfunction c() {}\n' });
    // Two paths settle nothing; the third places the project root, so the
    // unchanged index.php's parked includes of lib/a.php and lib/b.php link too.
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
    expect(stateOf(root, graph)).toEqual(full);
    fs.rmSync(path.join(root, 'lib/c.php'));
    await graph.sync();
    expect(phpIncludeTargets(graph, 'index.php')).toEqual([]);
    const fullRoot = tempRoot();
    write(fullRoot, before);
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('an edit that leaves the inferred web root where it was re-opens nothing', async () => {
    const root = tempRoot();
    write(root, { 'index.php': PHP_THREE_INCLUDES, 'lib/a.php': '<?php\nfunction a() {}\n', 'lib/b.php': '<?php\nfunction b() {}\n', 'lib/c.php': '<?php\nfunction c() {}\n' });
    const graph = await index(root);
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'lib/b.php': '<?php\nfunction b() { return 2; }\n', 'lib/d.php': '<?php\nfunction d() {}\n' });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
  }, 120_000);

  it('a page in a new folder takes the inferred web root and re-opens nothing else', async () => {
    const root = tempRoot();
    write(root, { 'index.php': PHP_THREE_INCLUDES, 'lib/a.php': '<?php\nfunction a() {}\n', 'lib/b.php': '<?php\nfunction b() {}\n', 'lib/c.php': '<?php\nfunction c() {}\n' });
    const graph = await index(root);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'news/item.php': "<?php\nrequire $_SERVER['DOCUMENT_ROOT'] . '/lib/a.php';\n" });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(phpIncludeTargets(graph, 'news/item.php')).toEqual(['lib/a.php']);
    expect(phpIncludeTargets(graph, 'index.php')).toEqual(['lib/a.php', 'lib/b.php', 'lib/c.php']);
  }, 120_000);

  it('a codegraph.json that sets no webRoot re-opens nothing, written or edited', async () => {
    const root = tempRoot();
    write(root, PHP_SITE);
    const graph = await index(root);
    const before = stateOf(root, graph);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/'] }) });
      await graph.sync();
      write(root, { 'codegraph.json': JSON.stringify({ deprioritize: ['scripts/', 'tools/'] }) });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(stateOf(root, graph)).toEqual(before);
  }, 120_000);

  it('a folder under a config\'s name is no config: it counts as absent, and the next candidate is read', async () => {
    const root = tempRoot();
    write(root, { ...C_BEFORE, 'build/compile_commands.json': compileDb(root, 'third') });
    fs.mkdirSync(path.join(root, 'compile_commands.json'));
    fs.mkdirSync(path.join(root, 'Cargo.toml'));
    const graph = await index(root);
    expect(includeTarget(graph, 'src/a.c')).toEqual(['third/foo.h']);
    const db = DatabaseConnection.open(getDatabasePath(root));
    try {
      const stored = db.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string };
      const snapshot = JSON.parse(stored.value) as Record<string, string>;
      expect(snapshot['compile_commands.json']).toBe('absent');
      expect(snapshot['Cargo.toml']).toBe('absent');
      expect(snapshot['build/compile_commands.json']).not.toBe('absent');
    } finally {
      db.close();
    }
  }, 120_000);

  it('a later process sees the change too', async () => {
    const root = tempRoot();
    write(root, TS_BEFORE);
    const first = await index(root);
    expect(callTargets(first, 'bar')).toEqual(['lib1/u.ts::foo']);
    first.close();
    graphs.splice(graphs.indexOf(first), 1);

    write(root, { 'tsconfig.json': tsconfig('lib2') });
    const second = await CodeGraph.open(root);
    graphs.push(second);
    await second.sync();
    expect(callTargets(second, 'bar')).toEqual(['lib2/u.ts::foo']);
  }, 120_000);

  it('an unchanged config re-opens nothing', async () => {
    const root = tempRoot();
    write(root, TS_BEFORE);
    const graph = await index(root);
    const before = stateOf(root, graph);
    // A body edit elsewhere: the import map is read again and found the same.
    write(root, { 'lib2/u.ts': 'export function foo() { return 3; }\n' });
    const result = await graph.sync();
    expect(result.filesModified).toBe(1);
    expect(stateOf(root, graph)).toEqual(before);
  }, 120_000);

  it('a manifest or compile database edit that moves no import re-opens nothing', async () => {
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      const root = tempRoot();
      write(root, { ...C_BEFORE, ...CARGO_BEFORE, 'compile_commands.json': compileDb(root, 'third') });
      const graph = await index(root);
      const before = stateOf(root, graph);
      reopen.mockClear();
      // A version bump, and a build that wrote its database again with more of the same.
      write(root, {
        'a/Cargo.toml': '[package]\nname = "a"\nversion = "0.2.0"\n\n[dependencies]\nb = { path = "../b" }\n',
        'compile_commands.json': JSON.stringify([
          { directory: root, file: 'src/a.c', command: 'cc -Ithird -c src/a.c' },
          { directory: root, file: 'src/b.c', command: 'cc -Ithird -c src/b.c' },
        ]),
      });
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
      expect(stateOf(root, graph)).toEqual(before);
    } finally {
      reopen.mockRestore();
    }
  }, 120_000);

  it('a compile database whose stamp has not moved is not read again', async () => {
    const root = tempRoot();
    write(root, { ...C_BEFORE, 'compile_commands.json': compileDb(root, 'third') });
    const file = path.join(root, 'compile_commands.json');
    const when = new Date(1_700_000_000_000);
    fs.utimesSync(file, when, when);
    const graph = await index(root);
    // Unreadable as JSON, and the same size and time: reading it would drop the directory.
    fs.writeFileSync(file, 'x'.repeat(fs.statSync(file).size));
    fs.utimesSync(file, when, when);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
  }, 120_000);

  it('an index from before manifests counted re-opens nothing on its first sync', async () => {
    const root = tempRoot();
    write(root, CARGO_BEFORE);
    const graph = await index(root);
    const db = DatabaseConnection.open(getDatabasePath(root));
    try {
      const stored = db.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string };
      const old = Object.fromEntries(Object.entries(JSON.parse(stored.value) as Record<string, string>)
        .filter(([rel]) => !/Cargo\.toml$|compile_commands\.json$/.test(rel))
        .map(([rel, entry]) => [rel, entry.split('@')[0]!]));
      db.getDb().prepare("UPDATE project_metadata SET value = ? WHERE key = 'module_config_snapshot'").run(JSON.stringify(old));
    } finally {
      db.close();
    }
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      await graph.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
  }, 120_000);

  it('a config edit that moves no mapping re-opens nothing: a tsconfig flag, a go.mod requirement', async () => {
    const tsRoot = tempRoot();
    write(tsRoot, TS_BEFORE);
    const ts = await index(tsRoot);
    const tsBefore = stateOf(tsRoot, ts);
    const goRoot = tempRoot();
    write(goRoot, GO_BEFORE);
    const go = await index(goRoot);
    const goBefore = stateOf(goRoot, go);
    // Every import a language has goes back for the sweep when its map moves;
    // an edit resolution never reads must not send them there.
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(tsRoot, { 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['lib1/*'] }, strict: true } }) });
      await ts.sync();
      write(goRoot, { 'go.mod': 'module example.com/app\n\ngo 1.22\n\nrequire golang.org/x/text v0.14.0\n' });
      await go.sync();
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      reopen.mockRestore();
    }
    expect(stateOf(tsRoot, ts)).toEqual(tsBefore);
    expect(stateOf(goRoot, go)).toEqual(goBefore);
  }, 120_000);
});

/** The config files the index's snapshot holds as present. */
function recordedConfigs(root: string): string[] {
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    const stored = db.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'module_config_snapshot'").get() as { value: string };
    return Object.entries(JSON.parse(stored.value) as ModuleConfigSnapshot).filter(([, entry]) => entry !== 'absent').map(([rel]) => rel);
  } finally {
    db.close();
  }
}

/** Index `before`, delete `removed`, sync; return the graph and what a full index of the final tree holds. */
async function syncDelete(before: Files, removed: string): Promise<{ root: string; graph: CodeGraph; full: string[] }> {
  const root = tempRoot();
  write(root, before);
  const graph = await index(root);
  // A config the index never read can't be seen to change.
  if (removed.endsWith('tsconfig.json')) expect(recordedConfigs(root)).toContain(removed);
  fs.rmSync(path.join(root, removed));
  await graph.sync();
  const fullRoot = tempRoot();
  const after = { ...before };
  delete after[removed];
  write(fullRoot, after);
  return { root, graph, full: stateOf(fullRoot, await index(fullRoot)) };
}

/** What a sync re-opens: whole languages, and the files of the calls that name files. */
function spyOnReopens() {
  const languages = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
  const inFiles = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesInFiles');
  return {
    languages,
    inFiles,
    files: (): string[] => inFiles.mock.calls.flatMap(([, files]) => files).sort(),
    restore: (): void => {
      languages.mockRestore();
      inFiles.mockRestore();
    },
  };
}

/** A package's own config, aliasing `@p/*` to one of its folders. */
const nestedPaths = (target: string): string =>
  JSON.stringify({ compilerOptions: { paths: { '@p/*': [`./${target}/*`] } } });

/** Files no config under test governs: enough that the governed ones are a minority. */
const BYSTANDERS: Files = Object.fromEntries(
  Array.from({ length: 8 }, (_, i) => [`other/f${i}.ts`, `export function other${i}() { return ${i}; }\n`])
);

const nestedPackage = (modules: Files): Files => ({
  ...BYSTANDERS,
  'pkg/tsconfig.json': nestedPaths('lib1'),
  ...modules,
});

const TWO_LIBS: Files = {
  'pkg/lib1/u.ts': 'export function foo() { return 1; }\n',
  'pkg/lib2/u.ts': 'export function foo() { return 2; }\n',
};

describe('a nested alias config re-opens only what it governs', () => {
  it('a nested config that mapped nothing is deleted: nothing is re-opened', async () => {
    const reopen = spyOnReopens();
    try {
      const { root, graph, full } = await syncDelete({
        ...BYSTANDERS,
        'pkg/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'pkg/u.ts': 'export function foo() { return 1; }\n',
        // Only a bare specifier has its folder's config read.
        'pkg/c.ts': "import { foo } from './u';\nimport pad from 'leftpad';\nexport function bar() { return pad(foo()); }\n",
      }, 'pkg/tsconfig.json');
      expect(reopen.languages).not.toHaveBeenCalled();
      expect(reopen.inFiles).not.toHaveBeenCalled();
      expect(stateOf(root, graph)).toEqual(full);
    } finally {
      reopen.restore();
    }
  }, 120_000);

  it("a nested config's paths retargeted: its folder and the folder's importers", async () => {
    const reopen = spyOnReopens();
    try {
      const { root, graph, full } = await syncEdit(nestedPackage({
        ...TWO_LIBS,
        'pkg/c.ts': "import { foo } from '@p/u';\nexport function bar() { return foo(); }\n",
        'app.ts': "import { bar } from './pkg/c';\nexport function go() { return bar(); }\n",
      }), { 'pkg/tsconfig.json': nestedPaths('lib2') });
      expect(callTargets(graph, 'bar')).toEqual(['pkg/lib2/u.ts::foo']);
      expect(reopen.languages).not.toHaveBeenCalled();
      expect(reopen.files()).toEqual(['app.ts', 'pkg/c.ts', 'pkg/lib1/u.ts', 'pkg/lib2/u.ts']);
      expect(stateOf(root, graph)).toEqual(full);
    } finally {
      reopen.restore();
    }
  }, 120_000);

  it("a file outside follows a barrel that re-exports by the folder's alias", async () => {
    const { root, graph, full } = await syncEdit(nestedPackage({
      ...TWO_LIBS,
      'pkg/barrel.ts': "export * from '@p/u';\n",
      'app.ts': "import { foo } from './pkg/barrel';\nexport function go() { return foo(); }\n",
    }), { 'pkg/tsconfig.json': nestedPaths('lib2') });
    expect(callTargets(graph, 'go')).toEqual(['pkg/lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a file outside follows a method inherited from a base imported by the alias', async () => {
    const { root, graph, full } = await syncEdit(nestedPackage({
      'pkg/lib1/base.ts': 'export class Base { run() { return 1; } }\n',
      'pkg/lib2/base.ts': 'export class Base { run() { return 2; } }\n',
      'pkg/derived.ts': "import { Base } from '@p/base';\nexport class Derived extends Base {}\n",
      'app.ts': "import { Derived } from './pkg/derived';\nexport function go() { const d = new Derived(); return d.run(); }\n",
    }), { 'pkg/tsconfig.json': nestedPaths('lib2') });
    expect(callTargets(graph, 'go')).toContain('pkg/lib2/base.ts::Base::run');
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a file outside follows when the file between it and the folder is edited in the same sync', async () => {
    const mid = (n: number): string => `import { Derived } from '../pkg/derived';\nexport class Mid extends Derived {}\nexport const n = ${n};\n`;
    const { root, graph, full } = await syncEdit(nestedPackage({
      'pkg/lib1/base.ts': 'export class Base { run() { return 1; } }\n',
      'pkg/lib2/base.ts': 'export class Base { run() { return 2; } }\n',
      'pkg/derived.ts': "import { Base } from '@p/base';\nexport class Derived extends Base {}\n",
      'shared/mid.ts': mid(1),
      'app.ts': "import { Mid } from './shared/mid';\nexport function go() { const d = new Mid(); return d.run(); }\n",
    }), { 'pkg/tsconfig.json': nestedPaths('lib2'), 'shared/mid.ts': mid(2) });
    expect(callTargets(graph, 'go')).toContain('pkg/lib2/base.ts::Base::run');
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a shared config reopens the packages that extend it and no other', async () => {
    const shared = (target: string): string =>
      JSON.stringify({ compilerOptions: { paths: { '@shared/*': [`../${target}/*`] } } });
    const member = (name: string): Files => ({
      [`${name}/tsconfig.json`]: JSON.stringify({ extends: '../config/tsconfig.shared.json' }),
      [`${name}/c.ts`]: `import { foo } from '@shared/u';\nexport function ${name}Bar() { return foo(); }\n`,
    });
    const reopen = spyOnReopens();
    try {
      const { root, graph, full } = await syncEdit({
        ...BYSTANDERS,
        'config/tsconfig.shared.json': shared('lib1'),
        'lib1/u.ts': 'export function foo() { return 1; }\n',
        'lib2/u.ts': 'export function foo() { return 2; }\n',
        ...member('a'),
        ...member('b'),
        'c/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'c/c.ts': "import { foo } from '../lib1/u';\nexport function cBar() { return foo(); }\n",
      }, { 'config/tsconfig.shared.json': shared('lib2') });
      expect(callTargets(graph, 'aBar')).toEqual(['lib2/u.ts::foo']);
      expect(callTargets(graph, 'bBar')).toEqual(['lib2/u.ts::foo']);
      expect(reopen.languages).not.toHaveBeenCalled();
      expect(reopen.files()).toEqual(['a/c.ts', 'b/c.ts']);
      expect(stateOf(root, graph)).toEqual(full);
    } finally {
      reopen.restore();
    }
  }, 120_000);

  it('a neutral tsconfig deleted beside a jsconfig with a baseUrl it was hiding', async () => {
    const { root, graph, full } = await syncDelete({
      ...BYSTANDERS,
      'pkg/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'pkg/jsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'pkg/util/u.ts': 'export function foo() { return 1; }\n',
      'other/util/u.ts': 'export function foo() { return 2; }\n',
      'pkg/c.ts': "import { foo } from 'util/u';\nexport function bar() { return foo(); }\n",
    }, 'pkg/tsconfig.json');
    expect(callTargets(graph, 'bar')).toEqual(['pkg/util/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a lazy route follows a barrel that re-exports by the folder\'s alias', async () => {
    const page = (n: number): string => `export default function Page() { return <p>${n}</p>; }\n`;
    const { root, graph, full } = await syncEdit(nestedPackage({
      'package.json': JSON.stringify({ name: 'app', dependencies: { react: '18', 'react-router-dom': '6' } }),
      'pkg/lib1/Page.tsx': page(1),
      'pkg/lib2/Page.tsx': page(2),
      'pkg/pages/index.ts': "export { default } from '@p/Page';\n",
      'app/routes.tsx': [
        "import { lazy } from 'react';",
        "import { createBrowserRouter } from 'react-router-dom';",
        "const Page = lazy(() => import(/* webpackChunkName: \"page\" */ '../pkg/pages'));",
        "export const router = createBrowserRouter([{ path: '/page', element: <Page /> }]);",
        '',
      ].join('\n'),
    }), { 'pkg/tsconfig.json': nestedPaths('lib2') });
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it.each<[string, Files]>([
    ['an import named like its package', { 'app.ts': "import { ui } from 'ui';\nexport function go() { return ui(); }\n" }],
    ['a re-export from its package', {
      'mid.ts': "export { ui as button } from 'ui';\n",
      'app.ts': "import { button } from './mid';\nexport function go() { return button(); }\n",
    }],
  ])('a file outside follows %s', async (_what, users) => {
    // The alias leads outside the folder, so only the package's entry ties the caller to it.
    const alias = (target: string): string => JSON.stringify({ compilerOptions: { paths: { '@p/*': [`../${target}/*`] } } });
    const { root, graph, full } = await syncEdit({
      ...BYSTANDERS,
      'package.json': JSON.stringify({ name: 'app', workspaces: ['packages/ui'] }),
      'packages/ui/package.json': JSON.stringify({ name: 'ui', main: 'index.ts' }),
      'packages/ui/tsconfig.json': alias('impl1'),
      'packages/ui/index.ts': "export { impl as ui } from '@p/impl';\n",
      'packages/impl1/impl.ts': 'export function impl() { return 1; }\n',
      'packages/impl2/impl.ts': 'export function impl() { return 2; }\n',
      ...users,
    }, { 'packages/ui/tsconfig.json': alias('impl2') });
    expect(callTargets(graph, 'go')).toEqual(['packages/impl2/impl.ts::impl']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it('a file outside follows a require() of a workspace package', async () => {
    const { root, graph, full } = await syncEdit(nestedPackage({
      ...TWO_LIBS,
      'package.json': JSON.stringify({ name: 'app', workspaces: ['pkg'] }),
      'pkg/package.json': JSON.stringify({ name: '@acme/pkg', main: 'index.ts' }),
      'pkg/index.ts': "export * from '@p/u';\n",
      'app.js': "const { foo } = require('@acme/pkg');\nfunction go() { return foo(); }\n",
    }), { 'pkg/tsconfig.json': nestedPaths('lib2') });
    expect(callTargets(graph, 'go')).toEqual(['pkg/lib2/u.ts::foo']);
    expect(stateOf(root, graph)).toEqual(full);
  }, 120_000);

  it.each([
    ['is left for the next one to see', 'lib3'],
    ['and put back is resolved by what it says again', 'lib2'],
  ])('a config edited while the sync runs %s', async (_what, last) => {
    const root = tempRoot();
    const before = nestedPackage({
      ...TWO_LIBS,
      'pkg/lib3/u.ts': 'export function foo() { return 3; }\n',
      'pkg/c.ts': "import { foo } from '@p/u';\nexport function bar() { return foo(); }\n",
    });
    write(root, before);
    const graph = await index(root);
    write(root, { 'pkg/tsconfig.json': nestedPaths('lib2') });
    // As a checkout does that is still writing files when the watcher syncs.
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesInFiles').mockImplementationOnce(function (this: ExtractionOrchestrator, languages, files) {
      write(root, { 'pkg/tsconfig.json': nestedPaths('lib3') });
      return this.resurrectResolutionEdgesInFiles(languages, files);
    });
    try {
      await graph.sync();
      write(root, { 'pkg/tsconfig.json': nestedPaths(last) });
      await graph.sync();
      expect(callTargets(graph, 'bar')).toEqual([`pkg/${last}/u.ts::foo`]);
      const calls = reopen.mock.calls.length;
      await graph.sync();
      expect(reopen.mock.calls.length).toBe(calls);
    } finally {
      reopen.mockRestore();
    }
    const fullRoot = tempRoot();
    write(fullRoot, { ...before, 'pkg/tsconfig.json': nestedPaths(last) });
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);

  it('a second config edited while the sync runs is left for the next one to see', async () => {
    const root = tempRoot();
    const before = nestedPackage({
      ...TWO_LIBS,
      'pkg/c.ts': "import { foo } from '@p/u';\nexport function bar() { return foo(); }\n",
      'two/tsconfig.json': nestedPaths('lib1'),
      'two/lib1/u.ts': 'export function foo() { return 1; }\n',
      'two/lib2/u.ts': 'export function foo() { return 2; }\n',
      'two/c.ts': "import { foo } from '@p/u';\nexport function baz() { return foo(); }\n",
    });
    write(root, before);
    const graph = await index(root);
    write(root, { 'pkg/tsconfig.json': nestedPaths('lib2') });
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesInFiles').mockImplementationOnce(function (this: ExtractionOrchestrator, languages, files) {
      write(root, { 'two/tsconfig.json': nestedPaths('lib2') });
      return this.resurrectResolutionEdgesInFiles(languages, files);
    });
    try {
      await graph.sync();
      expect(callTargets(graph, 'baz')).toEqual(['two/lib1/u.ts::foo']);
      await graph.sync();
    } finally {
      reopen.mockRestore();
    }
    expect(callTargets(graph, 'baz')).toEqual(['two/lib2/u.ts::foo']);
  }, 120_000);

  it('a governed file removed by the same sync leaves no importer behind', async () => {
    const root = tempRoot();
    const before = nestedPackage({
      'pkg/lib1/base.ts': 'export class Base { run() { return 1; } }\n',
      'pkg/lib2/base.ts': 'export class Base { run() { return 2; } }\n',
      'pkg/derived.ts': "import { Base } from '@p/base';\nexport class Derived extends Base {}\n",
      'shared/mid.ts': "export * from '../pkg/derived';\nimport { Base } from '../pkg/lib1/base';\nexport class Mid extends Base {}\n",
      'app.ts': "import { Derived } from './shared/mid';\nexport function go() { const d = new Derived(); return d.run(); }\n",
    });
    write(root, before);
    const graph = await index(root);
    fs.rmSync(path.join(root, 'pkg/derived.ts'));
    write(root, { 'pkg/tsconfig.json': nestedPaths('lib2') });
    const reopen = spyOnReopens();
    try {
      await graph.sync();
      expect(reopen.languages.mock.calls.map(([language]) => language)).toContain('typescript');
    } finally {
      reopen.restore();
    }
    const fullRoot = tempRoot();
    const after: Files = { ...before, 'pkg/tsconfig.json': nestedPaths('lib2') };
    delete after['pkg/derived.ts'];
    write(fullRoot, after);
    expect(stateOf(root, graph)).toEqual(stateOf(fullRoot, await index(fullRoot)));
  }, 120_000);
});

describe('what an alias config change reaches', () => {
  /** `files` on disk, a snapshot of its json files, and `changed` since: rewritten, or deleted. */
  function reach(files: Files, changed: string, rewritten?: string): ReturnType<typeof aliasConfigReach> {
    const root = tempRoot();
    write(root, files);
    const was: ModuleConfigSnapshot = Object.fromEntries(Object.keys(files).map((rel) => [rel, `before-${rel}@1:1`]));
    const now = { ...was, [changed]: rewritten === undefined ? 'absent' : 'after@2:2' };
    if (rewritten === undefined) fs.rmSync(path.join(root, changed));
    return aliasConfigReach(root, was, now, [changed]);
  }

  const chain: Files = {
    'configs/tsconfig.base.json': '{}',
    'configs/mid.json': JSON.stringify({ extends: './tsconfig.base.json' }),
    'pkg/tsconfig.json': JSON.stringify({ extends: '../configs/mid' }),
  };

  it('follows extends through other configs', () => {
    expect(reach(chain, 'configs/tsconfig.base.json', '{}')).toEqual({ dirs: ['configs', 'pkg'] });
  });

  it('finds the extenders of a deleted config, extends being a list', () => {
    expect(reach({
      'config/shared.json': '{}',
      'a/tsconfig.json': JSON.stringify({ extends: ['../config/shared.json'] }),
      'b/jsconfig.json': JSON.stringify({ extends: ['./missing.json', '../config/shared'] }),
    }, 'config/shared.json')).toEqual({ dirs: ['a', 'b'] });
  });

  it('is every reference for a config nothing names', () => {
    expect(reach({ 'config/shared.json': '{}' }, 'config/shared.json', '{}')).toBe('all');
  });

  it('takes in a file that reaches the folder by an awaited import()', async () => {
    const root = tempRoot();
    write(root, {
      ...BYSTANDERS,
      'pkg/barrel.ts': 'export const one = 1;\n',
      'app.ts': "export async function go() { const { one } = await import (\n  // why\n  './pkg/barrel'\n); return one; }\n",
      'computed.ts': "export const load = (name: string) => import('./pkg/' + name);\n",
    });
    const resolver = (await index(root) as unknown as { resolver: { aliasGovernedFiles(dirs: string[]): Promise<string[] | 'all'> } }).resolver;
    expect(await resolver.aliasGovernedFiles(['pkg'])).toEqual(['pkg/barrel.ts', 'app.ts']);
  }, 120_000);

  it('takes in a file that loads a folder\'s index.vue, and is all past half the files', async () => {
    const root = tempRoot();
    write(root, {
      ...BYSTANDERS,
      'pkg/layout/index.vue': '<script>\nexport default {};\n</script>\n',
      'app.ts': "export const layout = () => import('./pkg/layout');\n",
    });
    const resolver = (await index(root) as unknown as { resolver: { aliasGovernedFiles(dirs: string[]): Promise<string[] | 'all'> } }).resolver;
    expect(await resolver.aliasGovernedFiles(['pkg'])).toEqual(['pkg/layout/index.vue', 'app.ts']);
    expect(await resolver.aliasGovernedFiles(['other'])).toBe('all');
  }, 120_000);
});
