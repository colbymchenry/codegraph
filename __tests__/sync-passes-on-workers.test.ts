/**
 * A sync of a large project runs the synthesis passes on worker threads. The
 * graph is the one they give on the main thread: a worker reads the edges
 * without the synthesized ones the sync replaces, and with the Go `contains`
 * and `implements` edges the sync has made but not stored yet. A worker that
 * can't, dies or hangs costs time, never an edge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncPassesWorthWorkers } from '../src/resolution/callback-synthesizer';

const dist = path.resolve(__dirname, '..', 'dist');

const FILES: Record<string, string> = {
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'store/iface.go': 'package store\n\ntype Store interface {\n\tSave(id string) error\n\tLoad(id string) error\n}\n\nfunc Run(s Store) {\n\ts.Save("a")\n\ts.Load("a")\n}\n',
  'store/disk.go': 'package store\n\ntype Disk struct{}\n\nfunc (d *Disk) Save(id string) error { return nil }\n',
  // A method in another file than its type: its `contains` edge is synthesized first.
  'store/disk_load.go': 'package store\n\nfunc (d *Disk) Load(id string) error { return nil }\n',
  // Implements Store until the edit takes its Load away. Its files' other edges stay stored.
  'store/tape.go': 'package store\n\ntype Tape struct{}\n\nfunc (t *Tape) Save(id string) error { return nil }\n',
  'store/tape_load.go': 'package store\n\nfunc (t *Tape) Load(id string) error { return nil }\n',
  'web/bus.ts': "import { EventEmitter } from 'events';\nexport const bus = new EventEmitter();\nexport function onPaid() {}\nexport function onSent() {}\nbus.on('paid', onPaid);\nbus.on('sent', onSent);\nexport function pay() { bus.emit('paid'); }\nexport function send() { bus.emit('sent'); }\n",
};

/** Opens the index, edits, syncs, and prints what the workers did and the edges after. `sabotage` is run on each pool. */
const SCRIPT = `
const fs = require('fs');
const [dist, sabotage] = process.argv.slice(1);
if (process.env.THREAD_LIMIT) {
  const threads = require('worker_threads');
  const Worker = threads.Worker;
  let started = 0;
  threads.Worker = class extends Worker {
    constructor(file, ...rest) {
      if (String(file).endsWith('resolver-worker.js') && ++started > 1) throw new Error('no more threads');
      super(file, ...rest);
    }
  };
}
const { CodeGraph } = require(dist + '/index.js');
const { ResolverPool } = require(dist + '/resolution/resolver-pool.js');
const { SynthesisStage } = require(dist + '/db/synthesis-stage.js');
const { SYNTH_PASSES } = require(dist + '/resolution/callback-synthesizer.js');
const { ReferenceResolver } = require(dist + '/resolution/index.js');
const { QueryBuilder } = require(dist + '/db/queries.js');
const { DatabaseSync } = require('node:sqlite');
const log = [];
const tryCreate = ResolverPool.tryCreate.bind(ResolverPool);
ResolverPool.tryCreate = (...args) => {
  const pool = tryCreate(...args);
  if (!pool) return pool;
  log.push('pool');
  for (const pw of pool.workers) pw.worker.once('exit', () => log.push('exit'));
  const run = pool.runSynthPass.bind(pool);
  let done = false;
  pool.runSynthPass = async (name) => { const out = await run(name); if (!done) { done = true; log.push('pass'); } return out; };
  new Function('pool', sabotage)(pool);
  return pool;
};
const publish = SynthesisStage.prototype.publish;
SynthesisStage.prototype.publish = function (...args) { log.push('publish'); return publish.apply(this, args); };
// Passes run on this thread: whether any did, and how many at once.
let running = 0, together = 0;
for (const pass of SYNTH_PASSES) {
  const run = pass.run;
  pass.run = async (...args) => {
    if (log.at(-1) !== 'main') log.push('main');
    together = Math.max(together, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    try { return await run(...args); } finally { running--; }
  };
}
let refreshing = false, countedEdges = false;
const refresh = ReferenceResolver.prototype.refreshSynthesis;
ReferenceResolver.prototype.refreshSynthesis = async function (...args) {
  refreshing = true;
  try { return await refresh.apply(this, args); } finally { refreshing = false; }
};
const countBoth = QueryBuilder.prototype.getNodeAndEdgeCount;
QueryBuilder.prototype.getNodeAndEdgeCount = function () { countedEdges ||= refreshing; return countBoth.call(this); };
const warned = [];
console.warn = (message, context) => warned.push(message + ' ' + context.reason);
(async () => {
  const graph = await CodeGraph.open(process.cwd());
  fs.writeFileSync('web/bus.ts', fs.readFileSync('web/bus.ts', 'utf8').replace("bus.on('sent', onSent);\\n", ''));
  fs.writeFileSync('store/tape_load.go', 'package store\\n');
  const started = Date.now();
  await graph.sync();
  const ms = Date.now() - started;
  const again = [];
  if (process.env.SYNC_TWICE) {
    const first = log.length;
    fs.appendFileSync('web/bus.ts', "export function onLate() {}\\nbus.on('paid', onLate);\\n");
    await graph.sync();
    again.push(...log.splice(first));
  }
  graph.close();
  const db = new DatabaseSync('.codegraph/codegraph.db');
  const edges = db.prepare("select s.qualified_name || ' ' || e.kind || ' ' || t.qualified_name || ' ' || coalesce(e.line, '') || ' ' || coalesce(e.metadata, '') as edge from edges e join nodes s on s.id = e.source join nodes t on t.id = e.target order by 1").all().map((r) => r.edge);
  const pending = db.prepare("select value from project_metadata where key = 'synthesis_pending'").get()?.value;
  process.stdout.write(JSON.stringify({ log, edges, pending, ms, again, together, countedEdges, warned }));
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
`;

interface Run { log: string[]; edges: string[]; pending: string; ms: number; again: string[]; together: number; countedEdges: boolean; warned: string[] }

describe.skipIf(process.platform === 'win32')('synthesis passes of a sync on workers', () => {
  let root: string;
  let copies: string[];
  const env = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', DO_NOT_TRACK: '1', CODEGRAPH_NO_PARALLEL_RESOLVE: '' };

  beforeEach(() => {
    copies = [];
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-workers-'));
    for (const [file, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    const init = spawnSync(process.execPath, [path.join(dist, 'bin/codegraph.js'), 'init', '-y', root], { cwd: root, encoding: 'utf8', env });
    expect(init.status, init.stderr).toBe(0);
  });

  afterEach(() => {
    for (const dir of [root, ...copies]) fs.rmSync(dir, { recursive: true, force: true });
  });

  function sync(extra: NodeJS.ProcessEnv, sabotage = ''): Run {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-workers-'));
    copies.push(dir);
    fs.cpSync(root, dir, { recursive: true });
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', SCRIPT, dist, sabotage], {
      cwd: dir, encoding: 'utf8', timeout: 20_000, env: { ...env, CODEGRAPH_RESOLVE_WORKERS: '2', ...extra },
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as Run;
  }

  const onWorkers = { CODEGRAPH_SYNC_POOL_MIN_NODES: '0' };

  it('gives the edges the main thread gives, and has ended the workers before it stores them', () => {
    const alone = sync({});
    expect(alone.log).toEqual(['main', 'publish']);
    expect(alone.countedEdges).toBe(false);
    // What each half of the overlay is for: Go dispatch needs the unstored edges, and must not read the stored ones.
    expect(alone.edges.some((e) => /^Store::Load calls Disk::Load .*interface-impl/.test(e))).toBe(true);
    expect(alone.edges.some((e) => /^Store::Save calls Tape::Save /.test(e))).toBe(false);
    expect(alone.edges.some((e) => /^pay calls onPaid /.test(e))).toBe(true);
    expect(alone.edges.some((e) => /^send calls onSent /.test(e))).toBe(false);

    const pooled = sync(onWorkers);
    expect(pooled.log).toEqual(['pool', 'pass', 'exit', 'exit', 'publish']);
    expect(pooled.edges).toEqual(alone.edges);
    expect(pooled.pending).toBe('0');
    expect(pooled.countedEdges).toBe(false);
    expect(pooled.warned).toEqual([]);
  }, 60_000);

  it('goes on with passes that are slow, as long as one finishes in time', () => {
    const slow = "for (const { worker: w } of pool.workers) { const post = w.postMessage.bind(w); w.postMessage = (m) => m.type === 'synth' ? void setTimeout(() => post(m), 200) : post(m); } const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, ms === 600000 ? 2000 : ms);";
    const pooled = sync(onWorkers, slow);
    expect(pooled.ms).toBeGreaterThan(2500);
    expect(pooled.log).toEqual(['pool', 'pass', 'exit', 'exit', 'publish']);
  }, 60_000);

  it('starts workers for each sync, but no more once they failed', () => {
    expect(sync({ ...onWorkers, SYNC_TWICE: '1' }).again).toEqual(['pool', 'pass', 'exit', 'exit', 'publish']);
    const dies = "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => m.type === 'synth' ? void w.terminate() : post(m);";
    const failed = sync({ ...onWorkers, SYNC_TWICE: '1' }, dies);
    expect(failed.log[0]).toBe('pool');
    expect(failed.again).toEqual(['main', 'publish']);
    expect(failed.edges.some((e) => /^pay calls onLate /.test(e))).toBe(true);
  }, 60_000);

  // [what goes wrong, how]
  it.each([
    ['cannot stage the edges', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => post(m.type === 'stage' ? { ...m, edges: null } : m);"],
    ['cannot be sent the edges', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => { if (m.type === 'stage') throw new Error('could not be cloned'); post(m); };"],
    ['dies before it staged them', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => m.type === 'stage' ? void w.terminate() : post(m);"],
    ['never answers', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => { if (m.type !== 'stage') post(m); }; const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, ms === 30000 ? 300 : ms);"],
    ['dies in a pass', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => m.type === 'synth' ? void w.terminate() : post(m);"],
    ['throws in a pass', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => post(m.type === 'synth' ? { ...m, pass: 'gone' } : m);"],
    ['hangs in a pass', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => { if (m.type !== 'synth') post(m); }; const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, ms === 600000 ? 300 : ms);"],
    ['never starts', "pool.ready = () => new Promise(() => {}); const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, ms === 30000 ? 300 : ms);"],
  ])('keeps every edge when a worker %s', (_what, sabotage) => {
    const pooled = sync({ ...onWorkers, SYNC_TWICE: '1' }, sabotage);
    expect(pooled.log[0]).toBe('pool');
    expect(pooled.log.indexOf('publish')).toBe(pooled.log.length - 1);
    expect(pooled.log.filter((e) => e === 'exit')).toHaveLength(2);
    expect(pooled.edges).toEqual(sync({ SYNC_TWICE: '1' }).edges);
    expect(pooled.pending).toBe('0');
    // Here one pass at a time, once the workers' memory is free.
    expect(pooled.together).toBe(1);
    expect(pooled.log.slice(-4)).toEqual(['exit', 'exit', 'main', 'publish']);
    // A worker already gone is not waited for (5 s).
    expect(pooled.ms).toBeLessThan(5000);
    // The next sync of this process starts no workers, and the log says so, once.
    expect(pooled.again).toEqual(['main', 'publish']);
    expect(pooled.warned).toHaveLength(1);
    expect(pooled.warned[0]).toMatch(/^\[CodeGraph\] Worker threads failed during a sync\..* \S/);
  }, 60_000);

  it('goes on without a worker that is stuck and cannot be ended', () => {
    const stuck = "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.unref(); w.terminate = () => new Promise(() => {}); w.postMessage = (m) => { if (m.type === 'stage') post(m); }; const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, { 600000: 500, 5000: 100, 20000: 100 }[ms] ?? ms);";
    const pooled = sync({ ...onWorkers, SYNC_TWICE: '1' }, stuck);
    expect(pooled.log).toEqual(['pool', 'pass', 'exit', 'main', 'publish']);
    expect(pooled.again).toEqual(['main', 'publish']);
    expect(pooled.edges).toEqual(sync({ SYNC_TWICE: '1' }).edges);
    expect(pooled.pending).toBe('0');
  }, 60_000);

  it('ends the workers it started when the system refuses another', () => {
    const pooled = sync({ ...onWorkers, THREAD_LIMIT: '1', SYNC_TWICE: '1' });
    expect(pooled.log).toEqual(['pool', 'exit', 'main', 'publish']);
    expect(pooled.again).toEqual(['main', 'publish']);
    expect(pooled.pending).toBe('0');
  }, 60_000);

  it('starts no worker when the project is small or workers are turned off', () => {
    expect(sync({ CODEGRAPH_SYNC_POOL_MIN_NODES: '' }).log).toEqual(['main', 'publish']);
    expect(sync({ ...onWorkers, CODEGRAPH_RESOLVE_WORKERS: '0' }).log).toEqual(['main', 'publish']);
    expect(sync({ ...onWorkers, CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }).log).toEqual(['main', 'publish']);
  }, 60_000);
});

describe('syncPassesWorthWorkers', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is for a project large enough to gain, and not so large that a failed pass is skipped', () => {
    expect([19_999, 20_000, 1_500_000, 1_500_001].map((n) => syncPassesWorthWorkers(n, 'linux'))).toEqual([false, true, true, false]);
    expect(syncPassesWorthWorkers(50_000, 'win32')).toBe(false);
    vi.stubEnv('CODEGRAPH_SYNC_POOL_MIN_NODES', '100');
    expect([99, 100, 1_500_001].map((n) => syncPassesWorthWorkers(n, 'linux'))).toEqual([false, true, false]);
    vi.stubEnv('CODEGRAPH_SYNC_POOL_MIN_NODES', 'lots');
    expect(syncPassesWorthWorkers(19_999, 'linux')).toBe(false);
  });
});
