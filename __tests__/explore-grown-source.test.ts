import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { ToolHandler } from '../src/mcp/tools';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

describe('one-symbol explore after an indexed file outgrows the size limit', () => {
  let dir: string | undefined;
  let cg: CodeGraph | undefined;
  let handler: ToolHandler | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    handler?.closeAll();
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('tries source at the size limit and leaves larger files to the fallback read', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-explore-grown-'));
    const file = path.join(dir, 'target.ts');
    fs.writeFileSync(file, 'export function namedTarget() { return "IndexedBody"; }\n');
    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    handler = new ToolHandler(cg);
    const explore = () => handler!.execute('codegraph_explore', { query: 'namedTarget' });

    const realFile = fs.realpathSync(file);
    const read = vi.spyOn(fs, 'readFileSync');
    const sourceReads = () => read.mock.calls.filter(([source]) => source === realFile).length;

    const current = await explore();
    expect(current.isError).toBeFalsy();
    expect(current.content[0]?.text).toContain('return "IndexedBody"');
    expect(sourceReads()).toBe(1);

    fs.writeFileSync(file, 'export function differentTarget() { return "ShiftedBody"; }\n');
    fs.truncateSync(file, MAX_SOURCE_FILE_SIZE_BYTES);
    read.mockClear();
    const atLimit = await explore();
    expect(atLimit.isError).toBeFalsy();
    expect(sourceReads()).toBe(2); // The probe reads it, then the fallback verifies its own read.

    fs.truncateSync(file, MAX_SOURCE_FILE_SIZE_BYTES + 1);
    read.mockClear();
    const grown = await explore();
    expect(grown.isError).toBeFalsy();
    expect(grown.content[0]?.text).toMatch(/target\.ts.*changed on disk after.*source omitted/);
    expect(grown.content[0]?.text).not.toMatch(/IndexedBody|ShiftedBody/);
    expect(grown.content[0]?.text).toBe(atLimit.content[0]?.text);
    expect(sourceReads()).toBe(1);
  });
});
