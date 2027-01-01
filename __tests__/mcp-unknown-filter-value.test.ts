/**
 * A `kind` or `format` that does not exist is named in the answer, with the
 * values that do. An unknown kind used to answer "No results found" for a
 * symbol that is there, and an unknown format silently became the tree.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';

let tmpDir: string;
let cg: CodeGraph;
let handler: ToolHandler;

const ask = async (tool: string, args: Record<string, unknown>) => {
  const res = await handler.execute(tool, args);
  return { text: res.content[0]!.text, isError: res.isError };
};

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-unknown-value-'));
  fs.writeFileSync(path.join(tmpDir, 'price.ts'), 'export type Price = number;\nexport function roundPrice(n: Price): Price { return n; }\n');
  cg = CodeGraph.initSync(tmpDir);
  await cg.indexAll();
  handler = new ToolHandler(cg);
});

afterAll(() => {
  cg.destroy();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('unknown filter values', () => {
  it('codegraph_search searches every kind and names the real ones', async () => {
    const { text, isError } = await ask('codegraph_search', { query: 'roundPrice', kind: 'func' });
    expect(isError).toBeFalsy();
    expect(text).toContain('**roundPrice** (function)');
    expect(text).toContain('there is no kind "func" — showing every kind instead. Kinds: file, module, class');
    expect((await ask('codegraph_search', { query: 'nothingLikeThis', kind: 'func' })).text).toMatch(/^No results found for "nothingLikeThis"\n.*no kind "func"/);
  });

  it('codegraph_search keeps filtering by a real kind, `type` included, without a note', async () => {
    for (const [kind, shown, hidden] of [['function', 'roundPrice', '**Price**'], ['type', '**Price**', 'roundPrice'], ['type_alias', '**Price**', 'roundPrice']] as const) {
      const { text } = await ask('codegraph_search', { query: 'price', kind });
      expect(text).toContain(shown);
      expect(text).not.toContain(hidden);
      expect(text).not.toContain('there is no kind');
    }
  });

  it('codegraph_files shows the tree and names the real formats', async () => {
    const plain = (await ask('codegraph_files', { format: 'tree' })).text;
    expect(plain).not.toContain('there is no format');
    const { text, isError } = await ask('codegraph_files', { format: 'table' });
    expect(isError).toBeFalsy();
    expect(text).toBe(`${plain}\n\n> **Note:** there is no format "table" — showing the tree instead. Formats: tree, flat, grouped, package.`);
  });
});
