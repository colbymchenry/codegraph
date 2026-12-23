/**
 * Regression & efficiency tests for ExtractionOrchestrator.sync() deduplication.
 *
 * Pins that sync() avoids redundant DB scans, filesystem stats, file reads,
 * SHA-256 hashes, and SQL queries while producing the exact same graph across
 * full, scoped, add, modify, remove, oversize, custom-extension, and barrel cases.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import CodeGraph from '../src/index';
import type { ExtractionOrchestrator } from '../src/extraction';
import type { QueryBuilder } from '../src/db/queries';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';

// Pass-through module object so `existsSync` / `statSync` calls can be counted.
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

function getInternals(cg: CodeGraph): { orchestrator: ExtractionOrchestrator; queries: QueryBuilder } {
  const internal = cg as unknown as {
    orchestrator: ExtractionOrchestrator;
    queries: QueryBuilder;
  };
  return { orchestrator: internal.orchestrator, queries: internal.queries };
}

describe('orchestrator.sync() deduplication', () => {
  let root: string;
  let cg: CodeGraph | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-dedup-'));
  });

  afterEach(() => {
    cg?.destroy();
    cg = null;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('loads tracked files only once on full reconcile and still heals wiped zero-node rows', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export function alpha() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'export function beta() { return 2; }\n');

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    const { queries } = getInternals(cg);
    const getAllFilesSpy = vi.spyOn(queries, 'getAllFiles');

    // No-op full sync should scan the files table once (not twice via healZeroNodeRows + tracked load).
    const noop = await cg.sync();
    expect(noop.filesAdded).toBe(0);
    expect(noop.filesModified).toBe(0);
    expect(noop.filesRemoved).toBe(0);
    expect(getAllFilesSpy).toHaveBeenCalledTimes(1);

    // Simulate a wiped error-free zero-node row (#1541): a single getAllFiles() pass heals and re-indexes it.
    getAllFilesSpy.mockClear();
    const rec = queries.getFileByPath('src/b.ts')!;
    queries.upsertFile({ ...rec, nodeCount: 0, errors: undefined });

    const healed = await cg.sync();
    expect(getAllFilesSpy).toHaveBeenCalledTimes(1);
    expect(healed.filesAdded).toBe(1);
    expect(queries.getFileByPath('src/b.ts')!.nodeCount).toBeGreaterThan(0);
    expect(cg.searchNodes('beta').length).toBeGreaterThan(0);
  });

  it('stats each tracked file only once per full or scoped sync', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const files = ['src/f1.ts', 'src/f2.ts', 'src/f3.ts', 'src/f4.ts'];
    for (const f of files) {
      fs.writeFileSync(path.join(root, f), `export const x_${path.basename(f, '.ts')} = 1;\n`);
    }

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    const existsSpy = vi.spyOn(fs, 'existsSync');
    const statSpy = vi.spyOn(fs, 'statSync');

    const isTarget = (p: fs.PathLike) => {
      const s = String(p);
      return files.some((f) => s.endsWith(path.sep + path.basename(f)));
    };

    try {
      // Full no-op sync: 1 statSync per tracked source file, 0 existsSync on them.
      await cg.sync();
      const fullExists = existsSpy.mock.calls.filter(([p]) => isTarget(p)).length;
      const fullStats = statSpy.mock.calls.filter(([p]) => isTarget(p)).length;
      expect(fullExists).toBe(0);
      expect(fullStats).toBe(files.length);

      // Scoped no-op sync on 2 files: 1 statSync per path (down from 3), 0 existsSync.
      existsSpy.mockClear();
      statSpy.mockClear();
      await cg.sync({ paths: ['src/f1.ts', 'src/f2.ts'] });
      const scopedExists = existsSpy.mock.calls.filter(([p]) => isTarget(p)).length;
      const scopedStats = statSpy.mock.calls.filter(([p]) => isTarget(p)).length;
      expect(scopedExists).toBe(0);
      expect(scopedStats).toBe(2);
    } finally {
      existsSpy.mockRestore();
      statSpy.mockRestore();
    }
  });

  it('batches definition-pair queries across multiple removed files and avoids per-file DB calls', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'keep.ts'), 'export function stay() { return 0; }\n');
    for (const name of ['r1', 'r2', 'r3', 'r4']) {
      fs.writeFileSync(path.join(root, 'src', `${name}.ts`), `export function fn_${name}() { return 1; }\n`);
    }

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    for (const name of ['r1', 'r2', 'r3', 'r4']) {
      fs.unlinkSync(path.join(root, 'src', `${name}.ts`));
    }

    const { queries } = getInternals(cg);
    const pairsSpy = vi.spyOn(queries, 'getNodeNamePairsByFiles');

    const res = await cg.sync();
    expect(res.filesRemoved).toBe(4);
    expect(res.definitionDelta).toEqual(expect.arrayContaining(['fn_r1', 'fn_r2', 'fn_r3', 'fn_r4']));
    // 1 batched call for the 4 removed files (+ 1 empty-list short-circuit for pairsAfter) — never 4 per-file calls.
    const nonEmptyCalls = pairsSpy.mock.calls.filter(([paths]) => paths.length > 0);
    expect(nonEmptyCalls).toHaveLength(1);
    expect(nonEmptyCalls[0]![0]).toHaveLength(4);
  });

  it('handles unstaged git deletions cleanly without marking removed files as failed', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });

    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'stay.ts'), 'export function stay() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'src', 'gone.ts'), 'export function gone() { return 2; }\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    // Delete on disk without `git rm` so `git ls-files` still lists `src/gone.ts`.
    fs.unlinkSync(path.join(root, 'src', 'gone.ts'));

    const res = await cg.sync();
    expect(res.filesRemoved).toBe(1);
    expect(res.removedFilePaths).toEqual(['src/gone.ts']);
    expect(res.failedFilePaths).toBeUndefined();
    expect(cg.searchNodes('gone')).toHaveLength(0);
  });

  it('skips re-export queries on add-only syncs while still detecting JS/TS barrel changes', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export function target() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'export function target() { return 2; }\n');
    fs.writeFileSync(path.join(root, 'src', 'barrel.ts'), "export { target } from './a';\n");

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    const { queries } = getInternals(cg);
    const reExportSpy = vi.spyOn(queries, 'getReExportStatementsByFiles');

    // Adding a new TS file should skip re-export queries (added files are never in reExportsChanged).
    fs.writeFileSync(path.join(root, 'src', 'brand-new.ts'), "export { target } from './a';\n");
    const addRes = await cg.sync();
    expect(addRes.filesAdded).toBe(1);
    expect(reExportSpy).not.toHaveBeenCalled();

    // Retargeting an existing TS barrel MUST still detect reExportsChangedFilePaths.
    reExportSpy.mockClear();
    fs.writeFileSync(path.join(root, 'src', 'barrel.ts'), "export { target } from './b';\n");
    const barrelRes = await cg.sync();
    expect(barrelRes.filesModified).toBe(1);
    expect(barrelRes.reExportsChangedFilePaths).toEqual(['src/barrel.ts']);
    expect(reExportSpy).toHaveBeenCalledTimes(2);
  });

  it('reuses pre-read content/stats/hash via indexFileWithContent instead of re-reading through indexFile', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export function greet() { return "hi"; }\n');
    fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'export function farewell() { return "bye"; }\n');

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    const { orchestrator, queries } = getInternals(cg);
    const indexFileSpy = vi.spyOn(orchestrator, 'indexFile');
    const indexWithContentSpy = vi.spyOn(orchestrator, 'indexFileWithContent');

    const nextContent = 'export function greet() { return "hello"; }\nexport function wave() { return 1; }\n';
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), nextContent);
    fs.writeFileSync(path.join(root, 'src', 'c.ts'), 'export function added() { return 3; }\n');

    const res = await cg.sync();
    expect(res.filesModified).toBe(1);
    expect(res.filesAdded).toBe(1);
    expect(res.filesRemoved).toBe(0);

    expect(indexFileSpy).not.toHaveBeenCalled();
    expect(indexWithContentSpy).toHaveBeenCalledTimes(2);
    for (const call of indexWithContentSpy.mock.calls) {
      expect(call[3]?.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(call[3]?.extensionOverrides).toBeDefined();
    }

    expect(cg.searchNodes('wave').length).toBeGreaterThan(0);
    expect(cg.searchNodes('added').length).toBeGreaterThan(0);
    expect(queries.getFileByPath('src/a.ts')!.contentHash).toBe(
      indexWithContentSpy.mock.calls.find((c) => c[0] === 'src/a.ts')![3]!.contentHash
    );
  });

  it('preserves oversize-file skip markers and custom extension re-export detection through the pre-read path', async () => {
    fs.writeFileSync(
      path.join(root, 'codegraph.json'),
      JSON.stringify({ extensions: { '.customts': 'typescript' } })
    );
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'x.ts'), 'export function x() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'src', 'y.ts'), 'export function x() { return 2; }\n');
    fs.writeFileSync(path.join(root, 'src', 'reexp.customts'), "export { x } from './x';\n");

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    const bigPath = path.join(root, 'src', 'huge.ts');
    fs.writeFileSync(bigPath, 'a'.repeat(MAX_SOURCE_FILE_SIZE_BYTES + 10));
    fs.writeFileSync(path.join(root, 'src', 'reexp.customts'), "export { x } from './y';\n");

    const res = await cg.sync();
    expect(res.filesAdded).toBe(1);
    expect(res.filesModified).toBe(1);
    expect(res.reExportsChangedFilePaths).toEqual(['src/reexp.customts']);

    const { queries } = getInternals(cg);
    const bigRec = queries.getFileByPath('src/huge.ts');
    expect(bigRec?.nodeCount).toBe(0);
    expect(bigRec?.errors?.[0]?.code).toBe('size_exceeded');

    const second = await cg.sync();
    expect(second.filesAdded).toBe(0);
    expect(second.filesModified).toBe(0);
    expect(second.filesRemoved).toBe(0);
  });

  it('does not write ghost rows if a newly pre-read file is deleted before parsing', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'base.ts'), 'export function baseFn() { return 1; }\n');

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    const ephemeralPath = path.join(root, 'src', 'ephemeral.ts');
    fs.writeFileSync(ephemeralPath, 'export function ghostFn() { return 42; }\n');

    const { orchestrator, queries } = getInternals(cg);
    const indexWithContentSpy = vi.spyOn(orchestrator, 'indexFileWithContent');

    await cg.sync({
      onProgress: (p) => {
        if (p.phase === 'parsing' && p.currentFile === 'src/ephemeral.ts' && fs.existsSync(ephemeralPath)) {
          fs.unlinkSync(ephemeralPath);
        }
      },
    });

    expect(indexWithContentSpy).not.toHaveBeenCalled();
    expect(queries.getFileByPath('src/ephemeral.ts')).toBeNull();
    expect(cg.searchNodes('ghostFn')).toHaveLength(0);
  });

  it('falls back to indexFile when a pre-read file is modified again before parsing', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const targetPath = path.join(root, 'src', 'changing.ts');
    fs.writeFileSync(targetPath, 'export function v0Fn() { return 0; }\n');

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    fs.writeFileSync(targetPath, 'export function v1Fn() { return 1; }\n');

    const { orchestrator } = getInternals(cg);
    const indexFileSpy = vi.spyOn(orchestrator, 'indexFile');
    let rewrote = false;

    await cg.sync({
      onProgress: (p) => {
        if (p.phase === 'parsing' && p.currentFile === 'src/changing.ts' && !rewrote) {
          rewrote = true;
          // Distinct length so size changes deterministically even within the same mtime tick.
          fs.writeFileSync(targetPath, 'export function v2FnAfterPreRead() { return 200; }\n');
        }
      },
    });

    expect(indexFileSpy).toHaveBeenCalledWith('src/changing.ts', expect.anything());
    expect(cg.searchNodes('v2FnAfterPreRead').length).toBeGreaterThan(0);
    expect(cg.searchNodes('v1Fn')).toHaveLength(0);
  });

  it('preserves existing index rows and reports failedFilePaths on non-missing statSync errors (full and scoped)', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const keepPath = path.join(root, 'src', 'keep.ts');
    fs.writeFileSync(keepPath, 'export function keepFn() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'src', 'other.ts'), 'export function otherFn() { return 2; }\n');

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    const realStatSync = fs.statSync;
    const makeIoError = () => Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO' });
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      if (String(p) === keepPath) throw makeIoError();
      return realStatSync(p, opts);
    }) as typeof fs.statSync);

    try {
      const fullRes = await cg.sync();
      expect(fullRes.filesRemoved).toBe(0);
      expect(fullRes.failedFilePaths).toContain('src/keep.ts');
      expect(cg.searchNodes('keepFn').length).toBeGreaterThan(0);

      const scopedRes = await cg.sync({ paths: ['src/keep.ts'] });
      expect(scopedRes.filesRemoved).toBe(0);
      expect(scopedRes.failedFilePaths).toContain('src/keep.ts');
      expect(cg.searchNodes('keepFn').length).toBeGreaterThan(0);
    } finally {
      statSpy.mockRestore();
    }
  });

  it('falls back to indexFile cleanly once the 32 MiB pre-read cache budget is exceeded', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'seed.ts'), 'export function seedFn() { return 0; }\n');

    cg = CodeGraph.initSync(root);
    await cg.indexAll();

    // 9 files * ~3.9M chars = ~35.1M chars > 32M cap; each stays under the 4 MB file limit.
    const pad = `/* ${'x'.repeat(3_900_000)} */\n`;
    for (let i = 0; i < 9; i++) {
      fs.writeFileSync(path.join(root, 'src', `big_${i}.ts`), `export function bigFn_${i}() { return ${i}; }\n${pad}`);
    }

    const { orchestrator } = getInternals(cg);
    const indexFileSpy = vi.spyOn(orchestrator, 'indexFile');
    const indexWithContentSpy = vi.spyOn(orchestrator, 'indexFileWithContent');

    const res = await cg.sync();
    expect(res.filesAdded).toBe(9);
    // First 8 fit within 32M chars (~31.2M); the 9th falls back to indexFile().
    expect(indexFileSpy).toHaveBeenCalledTimes(1);
    expect(indexWithContentSpy).toHaveBeenCalledTimes(9);
    expect(cg.searchNodes('bigFn_0').length).toBeGreaterThan(0);
    expect(cg.searchNodes('bigFn_8').length).toBeGreaterThan(0);
  }, 30_000);
});
