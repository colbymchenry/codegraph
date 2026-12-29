import { spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const caller = 'launch.ts';
const target = 'zz.ts';
const competitor = 'aa.ts';
const callerSource = "import { sendOrder } from './zz';\nexport function launch() { return sendOrder(); }\n";
const definition = 'export function sendOrder() { return 2; }\n';

describe('sync when a caller loses read access during resolution', () => {
  let root: string;
  let graph: CodeGraph;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mid-permission-')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function targets(file = caller): Array<string | undefined> {
    return graph.getNodesInFile(file)
      .filter((node) => node.name === 'launch')
      .flatMap((node) => graph.getCallees(node.id))
      .map(({ node }) => node.filePath)
      .sort();
  }

  it.each([
    { size: 'small', deny: true },
    { size: 'large', deny: true },
    { size: 'small', deny: false },
    { size: 'small', deny: true, retry: true },
    { size: 'small', deny: false, retry: true },
  ])('keeps the original binding for %j', async ({ size, deny, retry }) => {
    const fullPath = path.join(root, caller);
    const calls = retry ? callerSource.replace('return sendOrder()', 'waitingForExport(); return sendOrder()') : callerSource;
    const source = size === 'small' ? calls : calls + '// padding\n'.repeat(6400);
    fs.writeFileSync(fullPath, source);
    fs.writeFileSync(path.join(root, target), definition);
    fs.writeFileSync(path.join(root, 'control.ts'), callerSource);
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(targets()).toEqual([target]);
    const original = graph.getFile(caller);
    const competitorSource = retry ? definition + 'export function waitingForExport() {}\n' : definition;
    fs.writeFileSync(path.join(root, competitor), competitorSource);
    const recoveredTargets = retry ? [competitor, target] : [target];

    const open = fs.openSync;
    const stat = fs.statSync;
    let readable = true;
    let reachedSweep = false;
    let openedBeforeSweep = false;
    let deniedOpens = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === fullPath) {
        if (!readable) {
          deniedOpens++;
          throw Object.assign(new Error('Caller open denied'), { code: 'EACCES' });
        }
        if (!reachedSweep) openedBeforeSweep = true;
      }
      return open(file, flags, mode);
    });
    vi.spyOn(fs, 'statSync').mockImplementation(((file, options) => {
      const stats = stat(file, options);
      // A mode change updates ctime while leaving size and mtime intact.
      if (!readable && file === fullPath && stats) stats.ctimeMs += 1;
      return stats;
    }) as typeof fs.statSync);

    const result = await graph.sync({
      paths: [competitor],
      onProgress: (event) => {
        if (event.phase === 'resolving' && event.current === 0 && event.total > 0 && openedBeforeSweep) {
          if (!reachedSweep && retry) expect(event.total).toBe(1);
          reachedSweep = true;
          readable = !deny;
        }
      },
    });

    expect(reachedSweep).toBe(true);
    expect(deniedOpens > 0).toBe(deny);
    expect.soft(result.filesAdded).toBe(1);
    expect.soft(result.failedFilePaths ?? []).toEqual(deny ? [caller] : []);
    expect.soft(result.permissionDeniedPaths ?? []).toEqual(deny ? [caller] : []);
    expect.soft(targets()).toEqual(deny ? [target] : recoveredTargets);
    expect.soft(targets('control.ts')).toEqual([target]);
    expect.soft(graph.getFile(caller)).toEqual(original);

    readable = true;
    graph.close();
    graph = CodeGraph.openSync(root);
    const parsed: string[] = [];
    const syncCaller = () => graph.sync({
      paths: [caller],
      onProgress: (event) => {
        if (event.phase === 'parsing' && event.currentFile) parsed.push(event.currentFile);
      },
    });
    const recovered = await syncCaller();
    expect.soft(recovered.failedFilePaths ?? []).toEqual([]);
    expect.soft(parsed).toEqual(deny ? [caller] : []);
    expect.soft(targets()).toEqual(recoveredTargets);
    expect.soft(graph.getFile(caller)?.contentHash).toBe(original?.contentHash);
    parsed.length = 0;
    await syncCaller();
    expect.soft(parsed).toEqual([]);
    expect.soft(targets()).toEqual(recoveredTargets);
  });
});

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

it.runIf(canDenyAccess)('preserves a caller that becomes unreadable in the resolver pool', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mid-permission-pool-')));
  const engine = path.resolve(__dirname, '../dist/index.js');
  try {
    const result = spawnSync(process.execPath, ['-e', String.raw`
      const fs = require('node:fs');
      const path = require('node:path');
      const { CodeGraph } = require(process.argv[1]);
      const root = process.argv[2];
      const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
      const names = ['sendOrder', 'sendInvoice', 'sendQuote', 'sendReceipt'];
      const definitions = names.map((name) => 'export function ' + name + '() { return 2; }').join('\n');
      const control = Array.from({ length: 1200 }, (_, i) => names[i % names.length] + '();').join('\n');
      write('launch.ts', "import { sendOrder } from './zz';\nexport function launch() { return sendOrder(); }");
      write('zz.ts', definitions);
      write('control.ts', "import { " + names.join(', ') + " } from './zz';\nexport function control() {\n" + control + "\n}");
      const caller = path.join(root, 'launch.ts');
      let graph = CodeGraph.initSync(root);
      const targets = () => graph.getNodesInFile('launch.ts')
        .filter((node) => node.name === 'launch')
        .flatMap((node) => graph.getCallees(node.id).map(({ node }) => node.filePath));
      (async () => {
        try {
          const initial = await graph.indexAll();
          if (!initial.success) throw new Error('Initial index failed');
          const before = targets();
          write('aa.ts', definitions);
          let denied = false;
          const sync = await graph.sync({
            paths: ['aa.ts'],
            onProgress(event) {
              if (event.phase === 'resolving' && event.current === 0 && event.total >= 1200) {
                fs.chmodSync(caller, 0);
                denied = true;
              }
            },
          });
          const during = targets();
          fs.chmodSync(caller, 0o644);
          graph.close();
          graph = CodeGraph.openSync(root);
          const parsed = [];
          await graph.sync({
            paths: ['launch.ts'],
            onProgress(event) {
              if (event.phase === 'parsing') parsed.push(event.currentFile);
            },
          });
          process.stdout.write(JSON.stringify({ before, during, after: targets(), denied, parsed,
            failed: sync.failedFilePaths ?? [], permissions: sync.permissionDeniedPaths ?? [] }));
        } finally {
          fs.chmodSync(caller, 0o644);
          graph.close();
        }
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `, engine, root], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODEGRAPH_NO_PARALLEL_RESOLVE: '',
        CODEGRAPH_PARALLEL_RESOLVE_MIN: '0',
        CODEGRAPH_RESOLVE_WORKERS: '2',
        CODEGRAPH_SYNTH_TIMINGS: '1',
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect.soft(result.stderr).toMatch(/sync-rebind:[^\n]*\b1206 edges[^\n]*[\s\S]*batch pool: 1201 refs/);
    expect(JSON.parse(result.stdout)).toEqual({
      before: [target], during: [target], after: [target], denied: true, parsed: [caller],
      failed: [caller], permissions: [caller],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
