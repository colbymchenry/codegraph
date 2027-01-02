/**
 * A Lua `local` belongs to its chunk: another file can never name it.
 *
 * kong's spec helpers re-bind busted's globals (`local it = it`,
 * `local assert = require "luassert"`); every other spec file's `it(…)` and
 * `assert(…)` linked to them — 4,166 and 1,234 times. koreader's
 * `local ipairs = ipairs` in one module took the whole project's `ipairs`.
 * A global function stays reachable.
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const roots: string[] = [];
afterAll(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

describe('Lua locals', () => {
  async function calls(source: string, ext = 'lua') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-scope-'));
    roots.push(root);
    const file = `scope.${ext}`;
    fs.writeFileSync(path.join(root, file), source);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      return cg.getOutgoingEdgesFrom(cg.getNodesInFile(file).map((n) => n.id), ['calls'])
        .map((edge) => [edge.line, cg.getNode(edge.target)!.startLine])
        .sort((a, b) => a[0]! - b[0]!);
    } finally {
      cg.close();
    }
  }

  it.each(['lua', 'luau'])('keeps local functions in their own %s block', async (ext) => {
    expect(await calls(`do
  local function fresh()
    return {}
  end
  fresh()
end
do
  local function fresh() end
  fresh()
end
fresh()
`, ext)).toEqual([[5, 2], [9, 8]]);
  });

  it('restores the outer alias when the inner block ends', async () => {
    expect(await calls(`local function first() end
local function second() end
local run = first
do
  local run = second
  run()
end
run()
`)).toEqual([[6, 2], [8, 1]]);
  });

  it('keeps a branch local inside nested functions but out of the next branch', async () => {
    expect(await calls(`local function emit() end
if ready then
  local function emit() end
  -- end
  local text = [=[end
    do then]=]
  local function nested() emit() end
else
  emit()
end
emit()
`)).toEqual([[7, 3], [9, 1], [11, 1]]);
  });

  it('keeps repeat locals through the until condition', async () => {
    expect(await calls(`local function done() end
repeat
  local function done() end
until done()
done()
`)).toEqual([[4, 3], [5, 1]]);
  });

  it('are invisible outside their file; globals are not', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-local-'));
    roots.push(root);
    const files: Record<string, string> = {
      'spec/helpers.lua': `local it = it
local ipairs = ipairs
local function helper() return 1 end
function global_helper() return 2 end
return {}
`,
      'spec/plugin_spec.lua': `describe("plugin", function()
  it("works", function()
    for _, v in ipairs({ 1 }) do helper(v) end
    global_helper()
  end)
end)
`,
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const targets = cg
        .getOutgoingEdgesFrom(cg.getNodesInFile('spec/plugin_spec.lua').map((n) => n.id), ['calls'])
        .map((e) => cg.getNode(e.target)!.name)
        .sort();
      expect(targets).toEqual(['global_helper']);
    } finally {
      cg.close();
    }
  });
});
