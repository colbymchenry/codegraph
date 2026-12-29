import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { findDynamicBoundaries } from '../src/graph/dynamic-boundary-report';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const SOURCE_FILE = 'router.ts';
const SOURCE_MTIME = 1700000000;
const SAVE = [
  'export function runSave(table: Record<string, () => void>) {',
  "  table['save']();",
  '}',
  '',
].join('\n');
const LOAD = [
  'export function runLoad(table: Record<string, () => void>) {',
  "  table['load']();",
  '}',
  '',
].join('\n');

describe('dynamic boundary source reads', () => {
  let root: string;
  let source: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-dynamic-boundary-source-'));
    source = path.join(root, SOURCE_FILE);
    fs.writeFileSync(source, SAVE + LOAD);
    fs.utimesSync(source, SOURCE_MTIME, SOURCE_MTIME);
    cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  function saveNode() {
    const [node] = cg.getNodesByName('runSave');
    expect(node).toMatchObject({ filePath: SOURCE_FILE, startLine: 1, endLine: 3 });
    return node!;
  }

  it('reports the dispatch site when the source matches the index', () => {
    const node = saveNode();
    expect(findDynamicBoundaries(cg, [node])).toMatchObject([
      { node: { id: node.id }, sites: [{ form: 'computed-call', key: 'save', line: 2 }] },
    ]);
  });

  it('reads once for adjacent symbols and preserves mixed line endings and the final line', async () => {
    const loadAtEof = LOAD.replace("();\n}", "(); }").trimEnd();
    fs.writeFileSync(source, SAVE.replaceAll('\n', '\r\n') + loadAtEof);
    await cg.indexAll();
    const save = saveNode();
    const [load] = cg.getNodesByName('runLoad');
    expect(load).toMatchObject({ filePath: SOURCE_FILE, startLine: 4, endLine: 5 });
    const realSource = fs.realpathSync(source);
    const open = vi.spyOn(fs, 'openSync');

    expect(findDynamicBoundaries(cg, [load!, save])).toMatchObject([
      { node: { id: load!.id }, sites: [{ form: 'computed-call', key: 'load', line: 5 }] },
      { node: { id: save.id }, sites: [{ form: 'computed-call', key: 'save', line: 2 }] },
    ]);
    expect(open.mock.calls.filter(([file]) => file === realSource)).toHaveLength(1);

    fs.writeFileSync(source, LOAD + SAVE);
    expect(findDynamicBoundaries(cg, [load!, save])).toEqual([]);
  });

  it('skips source that has grown past the index size limit without reading its bytes', () => {
    const node = saveNode();
    expect(cg.getFile(SOURCE_FILE)?.size).toBeLessThan(MAX_SOURCE_FILE_SIZE_BYTES);
    fs.truncateSync(source, MAX_SOURCE_FILE_SIZE_BYTES + 1);
    const readFile = vi.spyOn(fs, 'readFileSync');
    const read = vi.spyOn(fs, 'readSync');

    const reports = findDynamicBoundaries(cg, [node]);

    expect(readFile).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(reports).toEqual([]);
  });

  it('skips a selected symbol whose indexed range moved in a concurrent sync', async () => {
    const reader = CodeGraph.openSync(root, { readOnly: true });
    try {
      const selected = reader.getNode(saveNode().id)!;
      expect(selected).toMatchObject({ startLine: 1, endLine: 3 });

      fs.writeFileSync(source, LOAD + SAVE);
      fs.utimesSync(source, SOURCE_MTIME + 2, SOURCE_MTIME + 2);
      await cg.sync();

      const [fresh] = reader.getNodesByName('runSave');
      expect(fresh).toMatchObject({ filePath: SOURCE_FILE, startLine: 4, endLine: 6 });
      expect(findDynamicBoundaries(reader, [selected])).toEqual([]);
      const expected = [
        { node: { id: fresh!.id }, sites: [{ form: 'computed-call', key: 'save', line: 5 }] },
      ];
      expect(findDynamicBoundaries(reader, [fresh!])).toMatchObject(expected);
      expect(findDynamicBoundaries(reader, [fresh!, selected])).toMatchObject(expected);
    } finally {
      reader.close();
    }
  });

  it('checks the selected range after a concurrent sync even when the id survives', async () => {
    const reader = CodeGraph.openSync(root, { readOnly: true });
    try {
      const selected = reader.getNode(saveNode().id)!;
      fs.writeFileSync(source, SAVE.replace("  table['save']();", "  // dispatch\n  table['save']();") + LOAD);
      await cg.sync();

      const [fresh] = reader.getNodesByName('runSave');
      expect(fresh).toMatchObject({ id: selected.id, startLine: 1, endLine: 4 });
      expect(findDynamicBoundaries(reader, [selected])).toEqual([]);
      expect(findDynamicBoundaries(reader, [fresh!])).toMatchObject([
        { node: { id: selected.id }, sites: [{ form: 'computed-call', key: 'save', line: 3 }] },
      ]);
    } finally {
      reader.close();
    }
  });

  it.each(['owner', 'signature'])('rejects a reused method id when the %s changes during sync', async (change) => {
    const method = (owner: string, key: string, type: string) => [
      `export class ${owner} {`,
      `  dispatch(table: ${type}) {`,
      `    table['${key}']();`,
      '  }',
      '}',
      '',
    ].join('\n');
    const first = method('Alpha', 'save', 'SaveTable');
    const second = method('Omega', 'load', 'SaveTable');
    fs.writeFileSync(source, first + second);
    fs.utimesSync(source, SOURCE_MTIME + 2, SOURCE_MTIME + 2);
    await cg.sync();

    const reader = CodeGraph.openSync(root, { readOnly: true });
    try {
      const selected = reader.getNodesByName('dispatch').find(n => n.startLine === 2)!;
      expect(selected.qualifiedName).toBe('Alpha::dispatch');
      fs.writeFileSync(source, change === 'owner' ? second + first : method('Alpha', 'load', 'LoadTable') + second);
      fs.utimesSync(source, SOURCE_MTIME + 4, SOURCE_MTIME + 4);
      await cg.sync();

      const fresh = reader.getNodesByName('dispatch').find(n => n.startLine === 2)!;
      expect(fresh).toMatchObject({ id: selected.id, startColumn: selected.startColumn,
        endLine: selected.endLine, endColumn: selected.endColumn });
      if (change === 'owner') expect(fresh.qualifiedName).toBe('Omega::dispatch');
      else expect(fresh.signature).not.toBe(selected.signature);
      expect(findDynamicBoundaries(reader, [selected])).toEqual([]);
      expect(findDynamicBoundaries(reader, [fresh])).toMatchObject([
        { sites: [{ key: 'load', line: 3 }] },
      ]);
    } finally {
      reader.close();
    }
  });

  it('keeps static and instance methods distinct when a sync swaps their positions', async () => {
    const staticMethod = "  static dispatch(table: any) {\n    table['save']();\n  }\n";
    const instanceMethod = "  dispatch(table: any) {\n    table['load']();\n  }\n";
    const writeClass = (methods: string, time: number) => {
      fs.writeFileSync(source, `export class Router {\n${methods}}\n`);
      fs.utimesSync(source, time, time);
    };
    writeClass(staticMethod + instanceMethod, SOURCE_MTIME + 2);
    await cg.sync();
    const reader = CodeGraph.openSync(root, { readOnly: true });
    try {
      const methods = () => reader.getNodesByName('dispatch').sort((a, b) => a.startLine - b.startLine);
      const selected = methods();
      expect(selected.map(n => n.isStatic)).toEqual([true, false]);

      writeClass(instanceMethod + staticMethod, SOURCE_MTIME + 4);
      await cg.sync();

      const fresh = methods();
      expect(fresh.map(n => n.isStatic)).toEqual([false, true]);
      expect(findDynamicBoundaries(reader, selected)).toEqual([]);
      expect(findDynamicBoundaries(reader, fresh)).toMatchObject([
        { node: { isStatic: false }, sites: [{ key: 'load', line: 3 }] },
        { node: { isStatic: true }, sites: [{ key: 'save', line: 6 }] },
      ]);
    } finally {
      reader.close();
    }
  });

  it('skips a moved dispatch site even when the indexed size and mtime still match', () => {
    const node = saveNode();
    fs.writeFileSync(source, LOAD + SAVE);
    fs.utimesSync(source, SOURCE_MTIME, SOURCE_MTIME);
    const stats = fs.statSync(source);
    expect(cg.getFile(SOURCE_FILE)).toMatchObject({ size: stats.size, modifiedAt: stats.mtimeMs });

    expect(findDynamicBoundaries(cg, [node])).toEqual([]);
  });
});
