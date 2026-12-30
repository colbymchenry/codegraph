/**
 * Disk-drift guard on code-slice renders (issue #1474).
 *
 * codegraph_node / codegraph_explore read CURRENT bytes from disk but slice
 * them at INDEXED line ranges. When a file changed after its last index sync,
 * that slice is a DIFFERENT symbol's code served under the requested name —
 * `isError: false`, introduced by the "verbatim … do not Read" guarantee. The
 * watcher-based pending banner (#403) cannot cover a project reached via
 * `projectPath` (cross-project instances have no watcher, by construction).
 *
 * The fix verifies freshness at the point of emission from data the index
 * already stores (file stats and content hash):
 * a drifted file is never rendered as a slice — small files ship whole and
 * current (Read-parity), large ones are omitted with an explicit notice.
 *
 * These tests exercise the full real path: real index + real
 * ToolHandler.execute(), including the cross-project `projectPath` form the
 * issue was filed against.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { ToolHandler, __setLoadCodeGraphForTests } from '../src/mcp/tools';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

/** ~1,100-line file: handler0…handler79 plus `orchestrate` at the bottom —
 * mirrors the issue's fixture. Big enough that explore takes the clustered
 * render and codegraph_node's whole-file stale fallback does NOT fit. */
function bigFileContent(): string {
  const parts: string[] = [];
  for (let h = 0; h < 80; h++) {
    parts.push(`/** handler number ${h} */`);
    parts.push(`export function handler${h}(input: string): string {`);
    for (let s = 0; s < 8; s++) {
      parts.push(`  const v${s} = input + "-step${s}-h${h}";`);
    }
    parts.push(`  return v7;`);
    parts.push(`}`);
    parts.push('');
  }
  parts.push(`export function orchestrate(input: string): string {`);
  parts.push(`  handler0(input);`);
  parts.push(`  handler1(input);`);
  parts.push(`  handler2(input);`);
  parts.push(`  handler3(input);`);
  parts.push(`  return input;`);
  parts.push(`}`);
  parts.push('');
  return parts.join('\n');
}

/** 45 lines of new helpers inserted at the top — shifts every symbol down. */
function insertedPrelude(): string {
  const parts: string[] = [];
  for (let h = 0; h < 4; h++) {
    parts.push(`/** inserted helper ${h} */`);
    parts.push(`export function insertedHelper${h}(x: number): number {`);
    for (let s = 0; s < 7; s++) {
      parts.push(`  x = x + ${s};`);
    }
    parts.push(`  return x;`);
    parts.push(`}`);
  }
  parts.push('');
  return parts.join('\n') + '\n';
}

const BIG_FILE_MTIME = 1700000000;

function getText(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }): string {
  return result.content.map((c) => c.text ?? '').join('\n');
}

describe('MCP stale-slice guard (#1474)', () => {
  let fixtureDir: string; // the project that goes stale
  let otherDir: string;   // a different indexed project — the server's default
  let cgFixture: CodeGraph;
  let cgOther: CodeGraph;
  let handler: ToolHandler;

  beforeEach(async () => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-stale-slice-fx-'));
    otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-stale-slice-other-'));
    fs.mkdirSync(path.join(fixtureDir, 'src'));
    fs.mkdirSync(path.join(otherDir, 'src'));
    const bigFile = path.join(fixtureDir, 'src', 'big.ts');
    fs.writeFileSync(bigFile, bigFileContent());
    fs.utimesSync(bigFile, BIG_FILE_MTIME, BIG_FILE_MTIME);
    fs.writeFileSync(
      path.join(fixtureDir, 'src', 'small.ts'),
      'export function smallTarget(n: number): number {\n  return n * 2;\n}\n',
    );
    fs.writeFileSync(
      path.join(otherDir, 'src', 'unrelated.ts'),
      'export function unrelated() { return 0; }\n',
    );

    cgFixture = CodeGraph.initSync(fixtureDir, { config: { include: ['**/*.ts'], exclude: [] } });
    await cgFixture.indexAll();
    cgOther = CodeGraph.initSync(otherDir, { config: { include: ['**/*.ts'], exclude: [] } });
    await cgOther.indexAll();
    // The issue's exact topology: the server's default project is a DIFFERENT
    // project; the stale one is reached via `projectPath` and therefore has no
    // watcher — the #403/#876 banners cannot fire for it by construction.
    // (The seam services ToolHandler's lazy cross-project require, which
    // vitest's module transform can't resolve.)
    __setLoadCodeGraphForTests(CodeGraph);
    handler = new ToolHandler(cgOther);
  });

  afterEach(() => {
    __setLoadCodeGraphForTests(null);
    try { handler.closeAll(); } catch { /* ignore */ }
    try { cgFixture.close(); } catch { /* ignore */ }
    try { cgOther.close(); } catch { /* ignore */ }
    for (const dir of [fixtureDir, otherDir]) {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function shiftBigFile(): void {
    const p = path.join(fixtureDir, 'src', 'big.ts');
    fs.writeFileSync(p, insertedPrelude() + fs.readFileSync(p, 'utf-8'));
  }

  it('checks containment once when returning a current node body', async () => {
    const direct = new ToolHandler(cgFixture);
    const file = path.join(cgFixture.getProjectRoot(), 'src', 'big.ts');
    const realpath = vi.spyOn(fs, 'realpathSync');
    try {
      const result = await direct.execute('codegraph_node', { symbol: 'handler0', includeCode: true });
      expect(result.isError).toBeFalsy();
      expect(getText(result)).toContain('-step0-h0"');
      expect(realpath.mock.calls.filter(([target]) => target === file)).toHaveLength(1);
    } finally {
      realpath.mockRestore();
      direct.closeAll();
    }
  });

  it('reuses late line offsets across lookups and replaces offsets after an edit', async () => {
    const direct = new ToolHandler(cgFixture);
    const lookup = async (name: string) => {
      const result = await direct.execute('codegraph_node', { symbol: name, includeCode: true });
      expect(result.isError).toBeFalsy();
      return getText(result);
    };
    const original = bigFileContent();
    const changed = original.replace('/** handler number 0 */', '      /** handler number 0 */')
      .replace('/** handler number 79 */', '/** handler #79 */');
    expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));

    const indexOf = String.prototype.indexOf;
    let newlineSearches = 0;
    const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, needle, from) {
      if (needle === '\n' && (this === original || this === changed)) newlineSearches++;
      return indexOf.call(this, needle, from);
    });
    try {
      expect(await lookup('handler70')).toContain('export function handler70(');
      expect(await lookup('handler0')).toContain('-step0-h0');
      newlineSearches = 0;
      expect(await lookup('handler71')).toContain('export function handler71(');
      expect(newlineSearches).toBeLessThan(256);

      const file = path.join(fixtureDir, 'src', 'big.ts');
      fs.writeFileSync(file, changed);
      fs.utimesSync(file, BIG_FILE_MTIME + 5, BIG_FILE_MTIME + 5);
      expect((await cgFixture.sync()).filesModified).toBe(1);
      expect(await lookup('handler70')).toContain('export function handler70(');
      expect(await lookup('handler0')).toContain('-step0-h0');
      newlineSearches = 0;
      expect(await lookup('handler71')).toContain('export function handler71(');
      expect(newlineSearches).toBeLessThan(256);
    } finally {
      spy.mockRestore();
      direct.closeAll();
    }
  });

  it('reuses verified late offsets when node lookups alternate files', async () => {
    const original = bigFileContent();
    const alternate = original.replaceAll('handler', 'workerx');
    const changed = original.replace('/** handler number 0 */', '      /** handler number 0 */')
      .replace('/** handler number 79 */', '/** handler #79 */');
    expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));
    fs.writeFileSync(path.join(fixtureDir, 'src', 'alternate.ts'), alternate);
    expect((await cgFixture.sync()).filesAdded).toBe(1);

    const direct = new ToolHandler(cgFixture);
    const indexOf = String.prototype.indexOf;
    let newlineSearches = 0;
    const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, needle, from) {
      if (needle === '\n' && (this === original || this === alternate || this === changed)) newlineSearches++;
      return indexOf.call(this, needle, from);
    });
    const lookup = async (name: string) => {
      newlineSearches = 0;
      const result = await direct.execute('codegraph_node', { symbol: name, includeCode: true });
      expect(result.isError).toBeFalsy();
      expect(getText(result)).toContain(`export function ${name}(`);
      return newlineSearches;
    };
    try {
      expect(await lookup('handler70')).toBeGreaterThan(256);
      expect(await lookup('workerx70')).toBeGreaterThan(256);
      expect(await lookup('handler0')).toBeLessThan(256);
      expect(await lookup('handler71')).toBeLessThan(256);
      expect(await lookup('workerx71')).toBeLessThan(256);

      const file = path.join(fixtureDir, 'src', 'big.ts');
      fs.writeFileSync(file, changed);
      fs.utimesSync(file, BIG_FILE_MTIME + 5, BIG_FILE_MTIME + 5);
      expect((await cgFixture.sync()).filesModified).toBe(1);
      expect(await lookup('handler70')).toBeGreaterThan(256);
      expect(await lookup('workerx71')).toBeLessThan(256);
      expect(await lookup('handler71')).toBeLessThan(256);
    } finally {
      spy.mockRestore();
      direct.closeAll();
    }
  });

  it('evicts the least recently used late offsets after sixteen verified files', async () => {
    const padding = '// padding\n'.repeat(800);
    const contents = Array.from({ length: 17 }, (_, index) => {
      const name = `offsetTarget${index}`;
      const source = `${padding}export function ${name}() { return ${index}; }\n`;
      fs.writeFileSync(path.join(fixtureDir, 'src', `${name}.ts`), source);
      return source;
    });
    expect((await cgFixture.sync()).filesAdded).toBe(contents.length);

    const direct = new ToolHandler(cgFixture);
    const indexOf = String.prototype.indexOf;
    const sources = new Set(contents);
    let newlineSearches = 0;
    const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, needle, from) {
      if (needle === '\n' && sources.has(this)) newlineSearches++;
      return indexOf.call(this, needle, from);
    });
    const lookup = async (index: number) => {
      newlineSearches = 0;
      const name = `offsetTarget${index}`;
      const result = await direct.execute('codegraph_node', { symbol: name, includeCode: true });
      expect(result.isError).toBeFalsy();
      expect(getText(result)).toContain(`export function ${name}() { return ${index}; }`);
      return newlineSearches;
    };
    try {
      for (let index = 0; index < 16; index++) await lookup(index);
      expect(await lookup(0)).toBeLessThan(256); // Refresh the oldest table.
      expect(await lookup(16)).toBeGreaterThan(256);
      expect(await lookup(0)).toBeLessThan(256);
      expect(await lookup(1)).toBeGreaterThan(256); // The untouched table was evicted.
    } finally {
      spy.mockRestore();
      direct.closeAll();
    }
  });

  it('rechecks the same symbol immediately after an edit and again after sync (cross-project)', async () => {
    const lookup = async () => getText(await handler.execute('codegraph_node', {
      symbol: 'handler0',
      includeCode: true,
      projectPath: fixtureDir,
    }));
    const clean = await lookup();
    expect(clean).toContain('-step0-h0');
    expect(clean).not.toContain('changed on disk');

    // The first inserted function now occupies handler0's indexed lines.
    shiftBigFile();
    const shifted = await lookup();
    expect(shifted).not.toContain('insertedHelper0');
    expect(shifted).toContain('changed on disk after it was last indexed');

    await cgFixture.sync();
    const synced = await lookup();
    expect(synced).not.toContain('changed on disk');
    expect(synced).not.toContain('insertedHelper0');
    expect(synced).toContain('-step0-h0');
    expect(synced).toContain('src/big.ts:47');
  });

  it('codegraph_node never serves another symbol\'s body from a drifted file (cross-project)', async () => {
    shiftBigFile();
    const result = await handler.execute('codegraph_node', {
      symbol: 'orchestrate',
      includeCode: true,
      projectPath: fixtureDir,
    });
    const text = getText(result);
    expect(result.isError).toBeFalsy();
    // The pre-fix failure: the indexed range now lands in handler76/handler77.
    expect(text).not.toContain('-h76');
    expect(text).not.toContain('handler77');
    // The drift is announced and the agent is pointed at trustworthy reads.
    expect(text).toContain('changed on disk after it was last indexed');
    expect(text).toContain('orchestrate');
  });

  it.each([
    ['codegraph_node', { symbol: 'handler0', includeCode: true }],
    ['codegraph_explore', { query: 'orchestrate handler0' }],
  ] as const)('%s detects moved symbols even when file size and mtime match the index', async (tool, args) => {
    const lookup = () => handler.execute(tool, { ...args, projectPath: fixtureDir });
    const clean = await lookup();
    expect(clean.isError).toBeFalsy();
    expect(getText(clean)).toContain('-step0-h0"');
    expect(getText(clean)).not.toContain('changed on disk');

    const relativePath = 'src/big.ts';
    const absolutePath = path.join(fixtureDir, relativePath);
    const original = fs.readFileSync(absolutePath, 'utf-8');
    const lastHandler = original.indexOf('/** handler number 79 */');
    const orchestrate = original.indexOf('export function orchestrate');
    // Move handler79 into handler0's old lines without adding or removing bytes.
    const moved = original.slice(lastHandler, orchestrate) + original.slice(0, lastHandler) + original.slice(orchestrate);
    fs.writeFileSync(absolutePath, moved);
    fs.utimesSync(absolutePath, BIG_FILE_MTIME, BIG_FILE_MTIME);

    const current = fs.statSync(absolutePath);
    expect(cgFixture.getFile(relativePath)).toMatchObject({ size: current.size, modifiedAt: current.mtimeMs });
    const [indexedHandler] = cgFixture.getNodesByName('handler0');
    expect(moved.split('\n')[indexedHandler!.startLine - 1]).toContain('export function handler79(');

    const shifted = await lookup();
    const text = getText(shifted);
    expect(shifted.isError).toBeFalsy();
    expect(text).not.toContain('-step0-h79"');
    expect(text).toContain('changed on disk after');
    expect(text).not.toMatch(/next (?:index )?sync/);
  });

  it.each([
    ['node', 'codegraph_node', { symbol: 'handler0', includeCode: true }],
    ['one-symbol explore', 'codegraph_explore', { query: 'handler0' }],
    ['general explore', 'codegraph_explore', { query: 'handler0 src/big.ts' }],
  ] as const)('%s omits changed indexed slices if the file disappears after reading', async (_name, tool, args) => {
    const relativePath = 'src/big.ts';
    const absolutePath = path.join(fixtureDir, relativePath);
    const moved = absolutePath + '.moved';
    const changed = bigFileContent().replace('function handler0(', 'function badSlice(').replace('-step0-h0', '-decoy-h0');
    fs.writeFileSync(absolutePath, changed);
    fs.utimesSync(absolutePath, BIG_FILE_MTIME, BIG_FILE_MTIME);
    const current = fs.statSync(absolutePath);
    expect(cgFixture.getFile(relativePath)).toMatchObject({ size: current.size, modifiedAt: current.mtimeMs });

    const direct = new ToolHandler(cgFixture);
    const read = fs.readFileSync;
    let removedAfterRead = false;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      const source = (read as (...args: unknown[]) => unknown)(file, options);
      if (!removedAfterRead && source === changed) {
        fs.renameSync(absolutePath, moved);
        removedAfterRead = true;
      }
      return source;
    }) as typeof fs.readFileSync);
    try {
      const result = await direct.execute(tool, { ...args });
      const text = getText(result);
      expect(removedAfterRead).toBe(true);
      expect(result.isError).toBeFalsy();
      expect(text).not.toContain('-decoy-h0');
      expect(text).not.toMatch(/next (?:index )?sync/);
    } finally {
      spy.mockRestore();
      direct.closeAll();
    }
  });

  it('codegraph_node serves the full CURRENT source of a small drifted file (Read-parity fallback)', async () => {
    const p = path.join(fixtureDir, 'src', 'small.ts');
    fs.writeFileSync(p, '/** new first line */\nexport const shift = 1;\n' + fs.readFileSync(p, 'utf-8'));
    const result = await handler.execute('codegraph_node', {
      symbol: 'smallTarget',
      includeCode: true,
      projectPath: fixtureDir,
    });
    const text = getText(result);
    expect(result.isError).toBeFalsy();
    expect(text).toContain('full CURRENT source');
    // Current content, including the just-inserted lines the index knows nothing about.
    expect(text).toContain('new first line');
    expect(text).toContain('smallTarget');
  });

  it('an identical rewrite (mtime churn, same bytes) does not trip the guard', async () => {
    const p = path.join(fixtureDir, 'src', 'big.ts');
    fs.writeFileSync(p, fs.readFileSync(p, 'utf-8'));
    const result = await handler.execute('codegraph_node', {
      symbol: 'orchestrate',
      includeCode: true,
      projectPath: fixtureDir,
    });
    const text = getText(result);
    expect(text).not.toContain('changed on disk');
    expect(text).toContain('export function orchestrate');
  });

  it('codegraph_explore omits (never mis-slices) a big drifted file and flags line refs', async () => {
    shiftBigFile();
    const result = await handler.execute('codegraph_explore', {
      query: 'orchestrate handler3',
      projectPath: fixtureDir,
    });
    const text = getText(result);
    expect(result.isError).toBeFalsy();
    expect(text).toContain('changed on disk after the last index sync');
    // No sliced body from the drifted file — its step lines must not appear.
    expect(text).not.toMatch(/-step\d-h\d/);
    // Line-reference caveat for the drifted file.
    expect(text).toContain('may be shifted');
  });

  it('verifies a file read again after the one-symbol answer falls through', async () => {
    const alpha = path.join(fixtureDir, 'src', 'alpha.ts');
    const zulu = path.join(fixtureDir, 'src', 'zulu.ts');
    const first = 'export function TwoPlaces() {\n  return "AlphaTarget";\n}\n';
    const second = 'export function BadSlice() {\n  return "ReadAgain";\n}\n';
    const padding = Array.from({ length: 700 }, (_, i) => `// filler line ${i} ......................................\n`).join('');
    fs.writeFileSync(alpha, first + padding + second);
    fs.writeFileSync(zulu, first.replace('AlphaTarget', 'ZuluTarget') + padding);
    fs.utimesSync(alpha, BIG_FILE_MTIME, BIG_FILE_MTIME);
    fs.utimesSync(zulu, BIG_FILE_MTIME, BIG_FILE_MTIME);
    await cgFixture.sync();

    // The stale overload forces the one-symbol answer to fall through.
    fs.writeFileSync(zulu, first.replace('AlphaTarget', 'ChangedNow') + padding);
    fs.utimesSync(zulu, BIG_FILE_MTIME, BIG_FILE_MTIME);
    const read = fs.readFileSync;
    const alphaPath = fs.realpathSync(alpha);
    let alphaReads = 0;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (file === alphaPath && ++alphaReads === 2) {
        fs.writeFileSync(alpha, second + padding + first);
        fs.utimesSync(alpha, BIG_FILE_MTIME, BIG_FILE_MTIME);
      }
      return (read as (...args: unknown[]) => unknown)(file, options);
    }) as typeof fs.readFileSync);
    try {
      const result = await handler.execute('codegraph_explore', { query: 'TwoPlaces', projectPath: fixtureDir });
      const text = getText(result);
      const current = fs.statSync(alpha);
      expect(alphaReads).toBeGreaterThanOrEqual(2);
      expect(cgFixture.getFile('src/alpha.ts')).toMatchObject({ size: current.size, modifiedAt: current.mtimeMs });
      expect(result.isError).toBeFalsy();
      expect(text).not.toContain('ReadAgain');
      expect(text).toMatch(/alpha\.ts.*changed on disk after/);
    } finally {
      spy.mockRestore();
    }
  });

  it('re-syncing the project restores normal output with no drift markers', async () => {
    shiftBigFile();
    await cgFixture.sync();
    // Fresh handler: the drift verdict is briefly memoized per handler.
    const freshHandler = new ToolHandler(cgOther);
    try {
      const result = await freshHandler.execute('codegraph_node', {
        symbol: 'orchestrate',
        includeCode: true,
        projectPath: fixtureDir,
      });
      const text = getText(result);
      expect(text).not.toContain('changed on disk');
      expect(text).toContain('export function orchestrate');
      // Location reflects the post-shift position (45 inserted lines).
      expect(text).toMatch(/Location:\*\* src\/big\.ts:\d+/);
    } finally {
      try { freshHandler.closeAll(); } catch { /* ignore */ }
    }
  });

  it('the guard also fires on the default project when no watcher is running', async () => {
    shiftBigFile();
    const direct = new ToolHandler(cgFixture);
    try {
      const result = await direct.execute('codegraph_node', {
        symbol: 'orchestrate',
        includeCode: true,
      });
      const text = getText(result);
      expect(text).not.toContain('handler77');
      expect(text).toContain('changed on disk after it was last indexed');
    } finally {
      try { direct.closeAll(); } catch { /* ignore */ }
    }
  });
});
