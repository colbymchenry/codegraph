/**
 * A sync's phases share one resolver pool: the changed files' references, the
 * failed ones they may answer, the sweep, and the synthesis passes. None of it
 * may show in the index: a sync on the pool leaves the rows a sync on one thread
 * leaves, a worker's failure included, and a small sync starts no worker. The one
 * exception is an answer one thread remembers from a list it no longer holds for:
 * there the pool gives what a fresh index gives.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { createResolver } from '../src/resolution';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { ResolverPool, SyncResolverPool, syncPoolWorthStarting } from '../src/resolution/resolver-pool';
import type { UnresolvedReference } from '../src/types';

const repo = path.resolve(__dirname, '..');
const cli = path.join(repo, 'dist/bin/codegraph.js');
const dump = path.join(repo, 'scripts/dump-graph.mjs');
const ALONE = { CODEGRAPH_NO_PARALLEL_RESOLVE: '1' };
const POOLED = { CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CODEGRAPH_RESOLVE_WORKERS: '2', CODEGRAPH_SYNTH_TIMINGS: '1' };

type Files = Record<string, string>;

function write(root: string, files: Files): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

describe('a sync on the pool', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-pool-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(root: string, args: string[], env: NodeJS.ProcessEnv): string {
    const result = spawnSync(process.execPath, [cli, ...args, root], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', DO_NOT_TRACK: '1', ...env },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stderr;
  }

  interface Rows { graph: string; edges: string; rest: string }

  /**
   * The graph by natural keys, every edge with the id it was given, and what the
   * next sync goes by: the synthesis passes' inputs, the files they could not
   * read, and the config files resolution read (their stamps left out).
   */
  function rows(root: string): Rows {
    const graph = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', dump, root], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const { db } = createDatabase(getDatabasePath(root), { readOnly: true });
    try {
      const json = (sql: string): string => db.prepare(sql).all().map((row) => JSON.stringify(row)).join('\n');
      return {
        graph,
        edges: json('SELECT * FROM edges ORDER BY id'),
        rest: [
          json('SELECT file_path FROM synthesis_inputs ORDER BY file_path'),
          json("SELECT key, value FROM project_metadata WHERE key IN ('module_config_snapshot', 'synthesis_read_retries') ORDER BY key").replace(/@[^"\\]*/g, ''),
        ].join('\n'),
      };
    } finally {
      db.close();
    }
  }

  /** The same edit synced on one thread and on the pool, from copies of one index. */
  function syncBoth(before: Files, after: Files, env: NodeJS.ProcessEnv = {}): { alone: Rows; pooled: Rows; indexed: Rows; log: string } {
    const roots = [path.join(dir, 'alone'), path.join(dir, 'pooled')] as const;
    write(roots[0], before);
    run(roots[0], ['init', '-y'], ALONE);
    fs.cpSync(roots[0], roots[1], { recursive: true, preserveTimestamps: true });
    const indexed = rows(roots[0]);
    for (const root of roots) write(root, after);
    run(roots[0], ['sync'], ALONE);
    const log = run(roots[1], ['sync'], { ...POOLED, ...env });
    return { alone: rows(roots[0]), pooled: rows(roots[1]), indexed, log };
  }

  function expectSame({ alone, pooled, indexed }: { alone: Rows; pooled: Rows; indexed: Rows }): void {
    expect(alone.graph === indexed.graph).toBe(false);
    expect(pooled.graph === alone.graph).toBe(true);
    expect(pooled.edges === alone.edges).toBe(true);
    expect(pooled.rest).toBe(alone.rest);
  }

  /** NODE_OPTIONS that make the synthesis pass `name` do `body` in a worker, and leave it alone on the main thread. */
  function inWorkerPass(name: string, body: string): NodeJS.ProcessEnv {
    return preload(`if (!require('worker_threads').isMainThread) {
  const { SYNTH_PASSES } = require(${JSON.stringify(path.join(repo, 'dist/resolution/callback-synthesizer.js'))});
  SYNTH_PASSES.find((pass) => pass.name === '${name}').run = async () => { require('fs').writeSync(2, 'failed ${name}\\n'); ${body} };
}\n`);
  }

  function preload(script: string): NodeJS.ProcessEnv {
    const file = path.join(dir, 'preload.cjs');
    fs.writeFileSync(file, script);
    return { NODE_OPTIONS: `--require ${JSON.stringify(file)}` };
  }

  const bus = (event: string, handler: string): Files => ({
    'bus.js': "const { EventEmitter } = require('events');\nconst bus = new EventEmitter();\nmodule.exports = { bus };\n",
    'handlers.js': `const { bus } = require('./bus');\nfunction ${handler}(doc) { return doc; }\nbus.on('${event}', ${handler});\nmodule.exports = { ${handler} };\n`,
    'service.js': `const { bus } = require('./bus');\nfunction save(doc) { bus.emit('${event}', doc); return doc; }\nmodule.exports = { save };\n`,
  });

  it('replaces the synthesized edges of an edited event bus', () => {
    const both = syncBoth(bus('saved', 'onSaved'), bus('removed', 'onRemoved'));
    expect(both.log).toMatch(/synthesis on the pool: 2 workers/);
    expectSame(both);
    expect(both.indexed.edges).toMatch(/event-emitter.*saved/);
    expect(both.pooled.edges).toMatch(/event-emitter.*removed/);
    expect(both.pooled.edges).not.toMatch(/event-emitter.*saved/);
  }, 120_000);

  // Speak is in another file than Dog, so only the edge the sync has just
  // staged says Dog has it, and only the staged `implements` edge that follows
  // leads the interface's call to it.
  const go = (methods: string): Files => ({
    'go.mod': 'module example.test/pets\n\ngo 1.22\n',
    'speaker.go': 'package pets\n\ntype Speaker interface {\n\tSpeak() string\n\tName() string\n}\n\nfunc Greet(s Speaker) string {\n\treturn s.Speak()\n}\n',
    'dog.go': 'package pets\n\ntype Dog struct{}\n',
    'dog_methods.go': `package pets\n\nfunc (d *Dog) Name() string { return "dog" }\n${methods}`,
  });

  it('gives the workers the Go edges the sync has staged and not published', () => {
    const both = syncBoth(go(''), go('\nfunc (d *Dog) Speak() string { return "woof" }\n'));
    expect(both.log).toMatch(/synthesis on the pool/);
    expectSame(both);
    expect(both.indexed.edges).not.toMatch(/interface-impl/);
    expect(both.pooled.edges).toMatch(/interface-impl/);
  }, 120_000);

  it.each([
    ['throws in it', "throw new Error('worker out of luck');"],
    ['dies in it', 'process.exit(3);'],
  ])('runs a synthesis pass on the main thread when a worker %s', (_how, body) => {
    const both = syncBoth(bus('saved', 'onSaved'), bus('removed', 'onRemoved'), inWorkerPass('emitterEdges', body));
    expect(both.log).toMatch(/failed emitterEdges/);
    expectSame(both);
    expect(both.pooled.edges).toMatch(/event-emitter.*removed/);
  }, 120_000);

  /** Classes that call their own methods, each other's helpers and what they inherit. */
  function services(edited: boolean): Files {
    const files = 6;
    const methods = 40;
    return Object.fromEntries(Array.from({ length: files }, (_, f) => {
      const body = Array.from({ length: methods }, (_unused, m) => {
        const calls = Array.from({ length: 6 }, (_c, c) =>
          `    this.method${f}_${(m + c) % methods}();\n    this.inherited${Math.max(0, f - 1)}();\n    helper${(f + c) % files}();`);
        return `  method${f}_${m}(): void {\n${calls.join('\n')}\n  }`;
      });
      return [`src/service${f}.ts`, [
        ...(f === 0 ? [] : [`import { Service${f - 1} } from './service${f - 1}';`]),
        ...Array.from({ length: files }, (_i, i) => i).filter((i) => i !== f).map((i) => `import { helper${i} } from './service${i}';`),
        `export function helper${f}(): void {}`,
        `export class Service${f}${f === 0 ? '' : ` extends Service${f - 1}`} {`,
        `  inherited${f}(): void {}`,
        ...(edited && f >= 3 ? [`  added${f}(): void { this.inherited0(); }`] : []),
        ...body,
        '}',
        '',
      ].join('\n')];
    }));
  }

  it('sees in a later list the base class an earlier one lacked', () => {
    // `member_` is a member of Base, whose header the edit adds: the changed
    // files' list looks for it before the retry of derived.h links X to Base.
    // One thread remembers that it found none, so this compares with a fresh index.
    const names = Array.from({ length: 30 }, (_, i) => `run${i}`);
    const calls = `void X::f() {\n${names.map((name) => `  member_.${name}();\n`.repeat(40)).join('')}}\n`;
    const klass = (name: string): string => `class ${name} {\n public:\n${names.map((method) => `  void ${method}() {}\n`).join('')}};\n`;
    const engines = klass('Engine') + klass('Motor');
    const { pooled, log } = syncBoth({
      'derived.h': '#include "base.h"\nclass X : public Base {\n public:\n  void f();\n};\n',
      'derived.cc': '#include "derived.h"\nvoid X::f() {}\n',
      'engines.h': engines,
      // Code that is no test then resolves through a view of the resolver, with memos of its own.
      '__mocks__/m.js': 'function mocked() {}\nmodule.exports = { mocked };\n',
    }, {
      'engines.h': `// Edited, its names as they were, so that the retry alone tries them again.\n${engines}`,
      'base.h': '#include "engines.h"\nclass Base {\n protected:\n  Engine member_;\n};\n',
      'derived.cc': `#include "derived.h"\n${calls}`,
    });
    expect(log).toMatch(/sync-failed-ref-retry: \d+ms \(12\d\d refs\)/);
    expect(log.match(/batch pool: 120\d refs/g)!.length).toBeGreaterThan(1);
    const fresh = path.join(dir, 'fresh');
    fs.cpSync(path.join(dir, 'pooled'), fresh, { recursive: true, filter: (file) => path.basename(file) !== '.codegraph' });
    run(fresh, ['init', '-y'], ALONE);
    expect(pooled.graph === rows(fresh).graph).toBe(true);
    expect(pooled.graph.match(/"kind":"calls".*member_\.run/g)).toHaveLength(1200);
  }, 120_000);

  it("resolves the changed files' references as one thread does", () => {
    const both = syncBoth(services(false), services(true));
    expect(both.log).toMatch(/batch pool: \d+ refs/);
    expectSame(both);
  }, 120_000);

  it('resolves them on the main thread when a worker batch fails', () => {
    const both = syncBoth(services(false), services(true), preload(`if (!require('worker_threads').isMainThread) {
  const { ReferenceResolver } = require(${JSON.stringify(path.join(repo, 'dist/resolution/index.js'))});
  ReferenceResolver.prototype.resolveListForAdmission = () => { require('fs').writeSync(2, 'failed a batch\\n'); throw new Error('worker out of luck'); };
}\n`));
    expect(both.log).toMatch(/failed a batch/);
    expect(both.log).not.toMatch(/synthesis on the pool/);
    expectSame(both);
  }, 120_000);

  it('retries failed references that an added export answers beside many it does not', () => {
    const names = Array.from({ length: 40 }, (_, i) => `late${i}`);
    const callers = Object.fromEntries(Array.from({ length: 5 }, (_, f) => [`src/caller${f}.ts`, [
      `import { ${names.join(', ')} } from './late';`,
      'declare const other: any;',
      ...names.map((name) => `export function use${f}_${name}(): void {\n${`  ${name}();\n${`  other.thing.${name}();\n`.repeat(4)}`.repeat(8)}}`),
      '',
    ].join('\n')]));
    const both = syncBoth(
      { ...callers, 'src/late.ts': 'export {};\n' },
      { 'src/late.ts': names.map((name) => `export function ${name}(): void {}\n`).join('') }
    );
    const retried = /sync-failed-ref-retry: \d+ms \((\d+) refs\)/.exec(both.log);
    // Of 1,600 calls that resolve and 6,400 that don't, more than one batch.
    expect(Number(retried?.[1])).toBeGreaterThan(7000);
    expect(both.log).toMatch(/batch pool: 5000 refs/);
    expectSame(both);
    expect(both.pooled.graph).toMatch(/"reference_name":"other\.thing\.late0".*"status":"failed"/);
  }, 120_000);
});

describe('the pool of one sync', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-pool-unit-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A pool whose workers come up at once, take the overlay, and fail every pass. */
  function fakePool(overrides: Partial<Record<keyof ResolverPool, unknown>> = {}): { pool: ResolverPool; destroy: ReturnType<typeof vi.fn> } {
    let closed = false;
    const destroy = vi.fn(async () => { closed = true; });
    const pool = {
      size: 1,
      ready: async () => undefined,
      refresh: () => undefined,
      stageSynthesis: () => undefined,
      runSynthPass: async () => { throw new Error('no workers'); },
      destroy,
      ...overrides,
    };
    Object.defineProperty(pool, 'usable', { get: () => !closed });
    return { pool: pool as unknown as ResolverPool, destroy };
  }

  /** A function that calls `count` names nothing declares. */
  function pendingCalls(db: DatabaseConnection, count: number): QueryBuilder {
    const q = new QueryBuilder(db.getDb());
    q.insertNode({
      id: 'fn:a', kind: 'function', name: 'a', qualifiedName: 'a', filePath: 'a.ts', language: 'typescript',
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0,
    });
    q.insertUnresolvedRefsBatch(Array.from({ length: count }, (_, i) => ({
      fromNodeId: 'fn:a', referenceName: `missing${i}`, referenceKind: 'calls', line: 1, column: i, filePath: 'a.ts', language: 'typescript',
    } as UnresolvedReference)));
    return q;
  }

  async function indexed(): Promise<CodeGraph> {
    write(root, { 'a.ts': 'export function a(): void {}\n', 'b.ts': "import { a } from './a';\nexport function b(): void { a(); }\n" });
    return CodeGraph.init(root, { index: true });
  }

  it('is not started by a small edit', async () => {
    const graph = await indexed();
    const start = vi.spyOn(ResolverPool, 'tryCreate');
    try {
      write(root, { 'a.ts': "import { EventEmitter } from 'events';\nconst bus = new EventEmitter();\nexport function a(): void { bus.emit('x'); }\nbus.on('x', a);\n" });
      expect((await graph.sync()).filesModified).toBe(1);
    } finally {
      graph.close();
    }
    expect(start).not.toHaveBeenCalled();
  });

  it('is closed by the synthesis a sync put off, which runs the passes it fails one at a time', async () => {
    const graph = await indexed();
    const { pool, destroy } = fakePool({ size: 4 });
    let running = 0;
    let most = 0;
    for (const pass of SYNTH_PASSES) {
      const run = pass.run;
      vi.spyOn(pass, 'run').mockImplementation(async (...args) => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setImmediate(resolve));
        const edges = await run(...args);
        running--;
        return edges;
      });
    }
    const start = vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue(pool);
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '0');
    try {
      const inner = graph as unknown as { queries: QueryBuilder; runDeferredSynthesis(): Promise<void> };
      inner.queries.setMetadata('synthesis_pending', '1');
      await inner.runDeferredSynthesis();
      expect(inner.queries.getMetadata('synthesis_pending')).toBe('0');
    } finally {
      graph.close();
    }
    expect(start).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalled();
    expect(most).toBe(1);
  });

  it('leaves for a later sync the files its workers could not read', async () => {
    const graph = await indexed();
    vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue(fakePool({ runSynthPass: async () => ({ edges: [], ms: 0, readFailures: ['b.ts'] }) }).pool);
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '0');
    try {
      const inner = graph as unknown as { queries: QueryBuilder; runDeferredSynthesis(): Promise<void> };
      inner.queries.setMetadata('synthesis_pending', '1');
      await inner.runDeferredSynthesis();
      expect(inner.queries.getMetadata('synthesis_read_retries')).toBe('["b.ts"]');
    } finally {
      graph.close();
    }
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('hears from a worker which files it could not read', async () => {
    (await indexed()).close();
    fs.chmodSync(path.join(root, 'b.ts'), 0);
    const { ResolverPool: BuiltPool }: typeof import('../src/resolution/resolver-pool') = require('../dist/resolution/resolver-pool.js');
    vi.stubEnv('CODEGRAPH_RESOLVE_WORKERS', '1');
    const pool = BuiltPool.tryCreate(getDatabasePath(root), root, []);
    try {
      await pool!.ready();
      pool!.stageSynthesis([], []);
      expect((await pool!.runSynthPass('emitterEdges')).readFailures).toEqual(['b.ts']);
    } finally {
      await pool?.destroy();
    }
  }, 60_000);

  it('goes on on the main thread for the rest of the sync once it has failed to start', async () => {
    const { pool, destroy } = fakePool({ ready: async () => { throw new Error('no workers'); } });
    const start = vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue(pool);
    const shared = new SyncResolverPool(path.join(root, 'x.db'), root, () => []);
    expect(shared.start()).toBe(pool);
    expect(await shared.settled()).toBeNull();
    expect(shared.started).toBe(false);
    expect(shared.start()).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalled();
  });

  it.each([
    ['is running', async () => undefined, true],
    ['is still starting', () => new Promise<void>(() => undefined), false],
  ])('takes a list of 20,000 references when it %s, and holds none of them up', async (_when, ready, onPool) => {
    write(root, { 'a.ts': 'callee();\n' });
    const db = DatabaseConnection.initialize(path.join(root, 'test.db'));
    try {
      const q = pendingCalls(db, 20_000);
      const refresh = vi.fn();
      const resolveBatch = vi.fn(async (batch: UnresolvedReference[]) => ({ resolved: [], unresolved: batch, deferredChain: [], deferredThisMember: [], byMethod: {} }));
      vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue(fakePool({ ready, refresh, resolveBatch }).pool);
      const shared = new SyncResolverPool(path.join(root, 'test.db'), root, () => []);
      shared.start();
      await new Promise((resolve) => setImmediate(resolve));
      expect(shared.booted).toBe(onPool);
      expect(shared.takesList(19_999)).toBe(false);
      expect(shared.takesList(20_000)).toBe(true);
      const resolver = createResolver(root, q);
      const refs = q.getUnresolvedReferences();
      const resolve = () => resolver.resolveAndPersistBatched(undefined, undefined, undefined, { dbPath: path.join(root, 'test.db'), shared }, false, refs);
      await resolve();
      expect(resolveBatch).toHaveBeenCalledTimes(onPool ? 4 : 0);
      expect(q.getUnresolvedReferencesCount()).toBe(0);
      // A later list starts on workers with nothing kept from this one.
      expect(refresh).not.toHaveBeenCalled();
      await resolve();
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('is started from 20,000 references, or for the synthesis of a graph of 100,000 nodes', () => {
    const start = vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue(fakePool().pool);
    const shared = new SyncResolverPool(path.join(root, 'x.db'), root, () => []);
    expect(shared.takesList(19_999)).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(shared.takesList(20_000)).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(syncPoolWorthStarting(99_999)).toBe(false);
    expect(syncPoolWorthStarting(100_000)).toBe(true);
  });

  it('takes no list when it cannot start', () => {
    vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue(null);
    expect(new SyncResolverPool(path.join(root, 'x.db'), root, () => []).takesList(1_000_000)).toBe(false);
  });

  it("shows the main thread the supertypes a worker's batch found", async () => {
    write(root, { 'a.ts': 'class T extends Base {}\nclass Base {}\n' });
    const db = DatabaseConnection.initialize(path.join(root, 'test.db'));
    try {
      const q = new QueryBuilder(db.getDb());
      for (const [i, name] of ['T', 'Base'].entries()) q.insertNode({
        id: `class:${name}`, kind: 'class', name, qualifiedName: name, filePath: 'a.ts', language: 'typescript',
        startLine: i + 1, endLine: i + 1, startColumn: 0, endColumn: 0, updatedAt: 0,
      });
      q.insertUnresolvedRefsBatch([{ fromNodeId: 'class:T', referenceName: 'Base', referenceKind: 'extends', line: 1, column: 16, filePath: 'a.ts', language: 'typescript' }]);
      vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '0');
      vi.spyOn(ResolverPool, 'worthParallel').mockReturnValue(true);
      vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue(fakePool({
        resolveBatch: async (batch: UnresolvedReference[]) => ({
          resolved: batch.map((original) => ({ original, targetNodeId: 'class:Base', confidence: 1, resolvedBy: 'exact-match' })),
          unresolved: [], deferredChain: [], deferredThisMember: [], byMethod: {},
        }),
      }).pool);
      const resolver = createResolver(root, q);
      const supertypes = (): string[] => resolver.getResolutionContext().getSupertypes!('T', 'typescript');
      expect(supertypes()).toEqual([]);
      const shared = new SyncResolverPool(path.join(root, 'test.db'), root, () => []);
      await resolver.resolveAndPersistBatched(undefined, undefined, undefined, { dbPath: path.join(root, 'test.db'), shared }, false, q.getUnresolvedReferences());
      expect(supertypes()).toEqual(['Base']);
    } finally {
      db.close();
    }
  });

  it('closes at once when its workers are already gone', () => {
    const script = `
const { ResolverPool } = require(process.argv[1]);
const pool = ResolverPool.tryCreate(process.argv[2], process.argv[3]);
pool.ready().catch(() => undefined).then(async () => {
  await Promise.all(pool.workers.map(({ worker }) => worker.terminate()));
  const start = Date.now();
  await pool.destroy(60_000);
  console.log('closed after ' + (Date.now() - start) + 'ms');
  process.exit(0);
});
`;
    DatabaseConnection.initialize(path.join(root, 'test.db')).close();
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', script, path.join(repo, 'dist/resolution/resolver-pool.js'), path.join(root, 'test.db'), root], {
      encoding: 'utf8',
      timeout: 45_000,
      env: { ...process.env, CODEGRAPH_RESOLVE_WORKERS: '2' },
    });
    expect(result.stdout).toMatch(/closed after \d+ms/);
  }, 60_000);

  it('leaves the pool running after a list, and stamps the config files its workers read', async () => {
    write(root, { 'a.ts': 'callee();\n', 'config/tsconfig.shared.json': '{}' });
    const db = DatabaseConnection.initialize(path.join(root, 'test.db'));
    try {
      const q = pendingCalls(db, 0);
      q.insertUnresolvedRefsBatch(['calls', 'imports', 'calls', 'imports', 'calls'].map((referenceKind, i) => ({
        fromNodeId: 'fn:a', referenceName: `missing${i}`, referenceKind, line: 1, column: i, filePath: 'a.ts', language: 'typescript',
      } as UnresolvedReference)));
      const batches: string[][] = [];
      const { pool, destroy } = fakePool({
        resolveBatch: async (batch: UnresolvedReference[]) => {
          batches.push(batch.map((ref) => ref.referenceName));
          return { resolved: [], unresolved: batch, deferredChain: [], deferredThisMember: [], byMethod: {} };
        },
      });
      vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '0');
      vi.spyOn(ResolverPool, 'worthParallel').mockReturnValue(true);
      vi.spyOn(ResolverPool, 'tryCreate').mockImplementation((_db, _root, _frameworks, _worth, _before, files) => {
        files!.add(path.join(root, 'config/tsconfig.shared.json'));
        return pool;
      });
      const resolver = createResolver(root, q);
      const shared = new SyncResolverPool(path.join(root, 'test.db'), root, () => []);
      // The last one is not in the list, so it stays pending.
      const refs = q.getUnresolvedReferences().slice(0, 4);
      await resolver.resolveAndPersistBatched(undefined, 1, undefined, { dbPath: path.join(root, 'test.db'), shared }, false, refs);
      // Prerequisites first and together, whatever the batch size.
      expect(batches).toEqual([['missing1', 'missing3'], ['missing0'], ['missing2']]);
      expect(q.getUnresolvedReferencesCount()).toBe(1);
      expect(shared.started).toBe(true);
      expect(destroy).not.toHaveBeenCalled();
      expect(resolver.getModuleConfigSnapshot(null)['config/tsconfig.shared.json']).toMatch(/@/);
    } finally {
      db.close();
    }
  });
});
