import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

function checkConfigChange(denial: 'none' | 'chmod' | 'injected', pool = false): void {
  const deny = denial !== 'none';
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-config-permission-')));
  const engine = path.resolve(__dirname, '../dist/index.js');
  try {
    const result = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', String.raw`
      const fs = require('node:fs');
      const path = require('node:path');
      const { DatabaseSync } = require('node:sqlite');
      const { CodeGraph, getDatabasePath } = require(process.argv[1]);
      const root = process.argv[2];
      const denial = process.argv[3];
      const repeats = Number(process.argv[4]);
      const caller = 'caller.ts';
      const callerPath = path.join(root, caller);
      const write = (file, contents) => fs.writeFileSync(path.join(root, file), contents);
      const configure = (target) => write('tsconfig.json', JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@api': [target] } },
      }));

      configure('zz');
      const definition = 'export function publicName() { return 1; }\n';
      write('aa.ts', definition);
      write('cc.ts', definition);
      write('zz.ts', definition);
      write(caller, "import { publicName } from './zz';\nexport function direct() { missingApi(); return publicName(); }\n");
      write('alias.ts', "import { publicName } from '@api';\nexport function aliased() {\n" +
        'publicName();\n'.repeat(repeats) + '}\n');

      let graph = CodeGraph.initSync(root);
      const targets = () => ['direct', 'aliased'].map((name) => [...new Set(graph.getNodesByName(name)
        .flatMap((node) => graph.getCallees(node.id))
        .map(({ node }) => node.filePath))]);
      const mode = fs.statSync(callerPath).mode & 0o777;
      const open = fs.openSync;
      let readable = true;
      const setReadable = (next) => {
        readable = next;
        if (denial === 'chmod') fs.chmodSync(callerPath, next ? mode : 0);
      };
      if (denial === 'injected') {
        fs.openSync = (file, ...args) => {
          if (!readable && file === callerPath) {
            throw Object.assign(new Error('Caller open denied'), { code: 'EACCES' });
          }
          return open(file, ...args);
        };
      }
      function readDatabase(read) {
        const db = new DatabaseSync(getDatabasePath(root), { readOnly: true });
        try {
          return read(db);
        } finally {
          db.close();
        }
      }
      function callerReferences() {
        return readDatabase((db) => db.prepare(
          'SELECT reference_name, reference_kind, line, col, status FROM unresolved_refs ' +
          'WHERE file_path = ? ORDER BY line, col, reference_kind'
        ).all(caller));
      }
      function retryRecorded() {
        return readDatabase((db) => {
          const row = db.prepare('SELECT value FROM project_metadata WHERE key = ?')
            .get('deferred_caller_rebinds');
          return JSON.parse(row?.value ?? '[]').includes(caller);
        });
      }
      function failures(sync) {
        return { failed: sync.failedFilePaths ?? [], denied: sync.permissionDeniedPaths ?? [] };
      }

      (async () => {
        try {
          if (!(await graph.indexAll()).success) throw new Error('Initial index failed');
          const before = targets();
          const beforeRefs = callerReferences();
          configure('aa');
          let reachedResolution = false;
          let retryRecordedDuringResolution = false;
          const sync = await graph.sync({
            onProgress(event) {
              if (event.phase !== 'resolving') return;
              if (event.current > 0) {
                // The marker must be committed before sync's final cleanup.
                if (denial !== 'none' && !retryRecordedDuringResolution) {
                  retryRecordedDuringResolution = retryRecorded();
                }
                return;
              }
              if (reachedResolution || !event.total) return;
              reachedResolution = true;
              console.error('config resolution started');
              if (denial !== 'none') setReadable(false);
            },
          });
          const during = targets();
          const duringRefs = callerReferences();
          configure('cc');
          const second = await graph.sync({ paths: ['alias.ts'] });
          const again = targets();
          const againRefs = callerReferences();
          graph.close();
          graph = CodeGraph.openSync(root);
          setReadable(true);
          const parsed = [];
          const retry = () => graph.sync({
            paths: [caller],
            onProgress(event) {
              if (event.phase === 'parsing' && event.currentFile) parsed.push(event.currentFile);
            },
          });
          const recovered = await retry();
          const retried = parsed.splice(0);
          await retry();
          process.stdout.write(JSON.stringify({
            before, during, again, after: targets(), reachedResolution,
            beforeRefs, duringRefs, againRefs, afterRefs: callerReferences(),
            retryRecordedDuringResolution, retryRecordedAfterRecovery: retryRecorded(),
            changed: sync.changedFilePaths ?? [],
            firstFailures: failures(sync),
            secondFailures: failures(second),
            recoveryFailed: recovered.failedFilePaths ?? [],
            retried, parsed,
          }));
        } finally {
          try { setReadable(true); } finally { graph.close(); }
        }
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `, engine, root, denial, pool ? '1200' : '1'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODEGRAPH_NO_PARALLEL_RESOLVE: pool ? '' : '1',
        CODEGRAPH_PARALLEL_RESOLVE_MIN: '0',
        CODEGRAPH_RESOLVE_WORKERS: '2',
        CODEGRAPH_SYNTH_TIMINGS: '1',
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const mode = pool ? 'pool' : 'seq';
    expect(result.stderr).toMatch(new RegExp(`config resolution started[\\s\\S]*batch ${mode}:`));
    const observed = JSON.parse(result.stdout);
    expect(observed.beforeRefs).toEqual([
      expect.objectContaining({ reference_name: 'missingApi', reference_kind: 'calls', status: 'failed' }),
    ]);
    const failures = { failed: deny ? ['caller.ts'] : [], denied: deny ? ['caller.ts'] : [] };
    expect(observed).toEqual({
      before: [['zz.ts'], ['zz.ts']],
      during: [['zz.ts'], ['aa.ts']],
      again: [['zz.ts'], ['cc.ts']],
      after: [['zz.ts'], ['cc.ts']],
      beforeRefs: observed.beforeRefs,
      duringRefs: observed.beforeRefs,
      againRefs: observed.beforeRefs,
      afterRefs: observed.beforeRefs,
      reachedResolution: true,
      retryRecordedDuringResolution: deny,
      retryRecordedAfterRecovery: false,
      changed: [],
      firstFailures: failures,
      secondFailures: failures,
      recoveryFailed: [],
      retried: deny ? ['caller.ts'] : [],
      parsed: [],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

it('moves the alias binding when both callers stay readable', () => {
  checkConfigChange('none');
});

it.runIf(canDenyAccess)('keeps a caller that loses read access during a config-only sync', () => {
  checkConfigChange('chmod');
});

it.runIf(canDenyAccess)('keeps a caller that loses read access during config resolution in the worker pool', () => {
  checkConfigChange('chmod', true);
});

it('reports a read denial without accumulating failed references across config changes', () => {
  checkConfigChange('injected');
});
