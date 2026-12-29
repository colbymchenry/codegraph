import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';
import { DatabaseConnection } from '../src/db';
import { ToolHandler } from '../src/mcp/tools';

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
}

describe('stale-index rename responsiveness', () => {
  const dirs: string[] = [];
  const openGraphs: CodeGraph[] = [];

  afterEach(() => {
    for (const cg of openGraphs.splice(0)) cg.close();
    delete process.env.CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS;
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('bulk directory rename syncs cooperatively without dropping live SQLite indexes', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bulk-rename-'));
    dirs.push(repo);

    // Git-tracked layout plus Python project config.
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFile(
      repo,
      'pyproject.toml',
      '[tool.pytest.ini_options]\npythonpath = ["assets/editorial"]\ntestpaths = ["tests"]\n'
    );

    for (let i = 0; i < 16; i++) {
      writeFile(
        repo,
        `assets/editorial/mod_${i}.py`,
        `def compute_metric_${i}(value: int) -> int:\n    return value + ${i}\n`
      );
      writeFile(
        repo,
        `tests/test_mod_${i}.py`,
        `from mod_${i} import compute_metric_${i}\n\ndef test_metric_${i}():\n    assert compute_metric_${i}(1) == ${i + 1}\n`
      );
      writeFile(
        repo,
        `archive/legacy_${i}.py`,
        `def obsolete_helper_${i}():\n    return ${i}\n`
      );
    }

    const cg = CodeGraph.initSync(repo);
    openGraphs.push(cg);
    await cg.indexAll();

    // Reorganize top-level directories and update pyproject.toml (triggers Python root fingerprint change).
    fs.mkdirSync(path.join(repo, 'shared'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.renameSync(path.join(repo, 'assets', 'editorial'), path.join(repo, 'shared', 'editorial'));
    fs.rmSync(path.join(repo, 'assets'), { recursive: true, force: true });
    fs.renameSync(path.join(repo, 'tests'), path.join(repo, 'scripts', 'tests'));
    fs.rmSync(path.join(repo, 'archive'), { recursive: true, force: true });
    writeFile(
      repo,
      'pyproject.toml',
      '[tool.pytest.ini_options]\npythonpath = ["shared/editorial"]\ntestpaths = ["scripts/tests"]\n'
    );

    const dropEdgeSpy = vi.spyOn(DatabaseConnection.prototype, 'beginBulkEdgeLoad');
    const dropRefSpy = vi.spyOn(DatabaseConnection.prototype, 'beginBulkRefLoad');

    let lastTick = Date.now();
    let maxStallMs = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      maxStallMs = Math.max(maxStallMs, now - lastTick - 20);
      lastTick = now;
    }, 20);
    const syncResult = await cg.sync();
    clearInterval(timer);

    expect(dropEdgeSpy).not.toHaveBeenCalled();
    expect(dropRefSpy).not.toHaveBeenCalled();
    expect(syncResult.filesAdded).toBe(32);
    expect(syncResult.filesRemoved).toBe(48);
    expect(maxStallMs).toBeLessThan(1500);

    // Secondary edge indexes must still be intact.
    const rawDb = (cg as unknown as { db: DatabaseConnection }).db.getDb();
    const edgeIdxNames = (rawDb.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_edges_kind', 'idx_edges_source_kind', 'idx_edges_target_kind', 'idx_edges_provenance', 'idx_edges_synthesis_site')`
    ).all() as Array<{ name: string }>).map((r) => r.name);
    expect(edgeIdxNames.sort()).toEqual([
      'idx_edges_kind',
      'idx_edges_provenance',
      'idx_edges_source_kind',
      'idx_edges_target_kind',
      'idx_edges_synthesis_site',
    ].sort());

    const handler = new ToolHandler(cg);
    const res = await handler.execute('codegraph_explore', { query: 'compute_metric_0 test_metric_0' });
    expect(res.isError).toBeFalsy();
    const text = res.content[0]?.text ?? '';
    expect(text).toContain('shared/editorial/mod_0.py');
    expect(text).toContain('scripts/tests/test_mod_0.py');
    expect(text).not.toContain('assets/editorial/mod_0.py');
    expect(text).not.toContain('archive/legacy_0.py');
  });

  it('codegraph_explore skips deleted paths before allocating maxFiles slots so live files are not starved', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stale-slots-'));
    dirs.push(repo);

    // Four files that rank highest (multiple matches + exact names) and two surviving files.
    for (let i = 1; i <= 4; i++) {
      writeFile(
        repo,
        `old_dir/moved_${i}.ts`,
        `export function staleRenameTarget() { return ${i}; }\n` +
        `export function staleRenameTargetHelper_${i}() { return staleRenameTarget(); }\n` +
        `export function staleRenameTargetRunner_${i}() { return staleRenameTargetHelper_${i}(); }\n`
      );
    }
    writeFile(
      repo,
      'live_dir/surviving_alpha.ts',
      `export function survivingAlpha_staleRenameTarget() { return 'alpha-live-body'; }\n`
    );
    writeFile(
      repo,
      'live_dir/surviving_beta.ts',
      `export function survivingBeta_staleRenameTarget() { return 'beta-live-body'; }\n`
    );

    const cg = CodeGraph.initSync(repo);
    openGraphs.push(cg);
    await cg.indexAll();

    // Remove the four top-ranked files on disk WITHOUT syncing yet (mid-catchup window).
    fs.rmSync(path.join(repo, 'old_dir'), { recursive: true, force: true });

    const handler = new ToolHandler(cg);
    const res = await handler.execute('codegraph_explore', {
      query: 'staleRenameTarget',
      maxFiles: 2,
    });
    expect(res.isError).toBeFalsy();
    const text = res.content[0]?.text ?? '';
    expect(text).toContain('live_dir/surviving_alpha.ts');
    expect(text).toContain('alpha-live-body');
    expect(text).toContain('live_dir/surviving_beta.ts');
    expect(text).toContain('beta-live-body');
    expect(text).not.toContain('old_dir/moved_1.ts');
    expect(text).not.toContain('old_dir/moved_2.ts');
  });

  it('follow-up tool calls do not re-wait a catch-up gate that has already timed out into the background', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gate-no-rewait-'));
    dirs.push(repo);
    writeFile(repo, 'src/app.ts', 'export function greetUser() { return "hello"; }\n');

    const cg = CodeGraph.initSync(repo);
    openGraphs.push(cg);
    await cg.indexAll();

    process.env.CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS = '120';
    const handler = new ToolHandler(cg);

    let releaseFirst!: () => void;
    const gate1 = new Promise<void>((resolve) => { releaseFirst = resolve; });
    handler.setCatchUpGate(gate1);

    // Call #1 waits up to the 120ms gate budget, then serves while gate1 runs in background.
    const t0 = Date.now();
    const res1 = await handler.execute('codegraph_explore', { query: 'greetUser' });
    const dt1 = Date.now() - t0;
    expect(res1.isError).toBeFalsy();
    expect(dt1).toBeGreaterThanOrEqual(95);

    // Call #2 arrives while the same gate1 is still unfinished: must NOT burn another 120ms.
    const t1 = Date.now();
    const res2 = await handler.execute('codegraph_explore', { query: 'greetUser' });
    const dt2 = Date.now() - t1;
    expect(res2.isError).toBeFalsy();
    expect(dt2).toBeLessThan(80);

    releaseFirst();
    await gate1;

    // A brand new gate registered later gets a fresh catch-up wait window.
    let releaseSecond!: () => void;
    const gate2 = new Promise<void>((resolve) => { releaseSecond = resolve; });
    handler.setCatchUpGate(gate2);

    const t2 = Date.now();
    const res3 = await handler.execute('codegraph_explore', { query: 'greetUser' });
    const dt3 = Date.now() - t2;
    expect(res3.isError).toBeFalsy();
    expect(dt3).toBeGreaterThanOrEqual(95);

    releaseSecond();
    await gate2;
  });
});
