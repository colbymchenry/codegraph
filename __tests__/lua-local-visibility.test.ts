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
  it.each(['callback', 'value, callback, ...', '\n  callback\n'])(
    'does not resolve a call through a function parameter (%s) to an unrelated global (#3927)', async (parameters) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-param-'));
      roots.push(root);
      fs.writeFileSync(path.join(root, 'caller.lua'), `function run_task(${parameters}) return callback() end
function run_global(other_callback) return callback() end
`);
      fs.writeFileSync(path.join(root, 'other.lua'), 'function callback() return 42 end\n');
      const cg = await CodeGraph.init(root, { index: true });
      try {
        const nodes = cg.getNodesInFile('caller.lua');
        const runTask = nodes.find((n) => n.name === 'run_task')!;
        const runGlobal = nodes.find((n) => n.name === 'run_global')!;
        const callback = cg.getNodesInFile('other.lua').find((n) => n.name === 'callback')!;
        expect(runTask).toBeDefined();
        expect(runGlobal).toBeDefined();
        expect(callback).toBeDefined();
        expect(cg.getOutgoingEdgesFrom([runTask.id], ['calls'])).toEqual([]);
        expect(cg.getOutgoingEdgesFrom([runGlobal.id], ['calls']).map((e) => e.target)).toEqual([callback.id]);
      } finally {
        cg.close();
      }
    });

  it('keeps the known default of a parameter as a possible callee (#3927)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-default-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'main.lua'), `local pump = {}

function pump.step() end

function pump.all(step)
    step = step or pump.step
    return step()
end
`);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const nodes = cg.getNodesInFile('main.lua');
      const all = nodes.find((n) => n.qualifiedName === 'pump::all')!;
      const step = nodes.find((n) => n.qualifiedName === 'pump::step')!;
      expect(cg.getOutgoingEdgesFrom([all.id], ['calls']).map((e) => e.target)).toEqual([step.id]);
    } finally {
      cg.close();
    }
  });

  it('rejects later or superseded assignments and defaults shadowed by parameters', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-order-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'main.lua'), `local pump = {}
function pump.step() end
function other() end
function early(step)
    step()
    step = step or pump.step
end
function changed(step, other)
    step = step or pump.step
    step = other
    return step()
end
function receiver(step, pump)
    step = step or pump.step
    return step()
end
`);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const callers = cg.getNodesInFile('main.lua').filter((n) => ['early', 'changed', 'receiver'].includes(n.name));
      expect(callers).toHaveLength(3);
      expect(cg.getOutgoingEdgesFrom(callers.map((n) => n.id), ['calls'])).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it('keeps a captured parameter from linking to a global in a nested function (#3927)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-capture-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'main.lua'), `function callback() end

function outer(callback)
    local function inner()
        callback()
    end
    inner()
end
`);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const nodes = cg.getNodesInFile('main.lua');
      const inner = nodes.find((n) => n.qualifiedName === 'outer::inner')!;
      expect(cg.getOutgoingEdgesFrom([inner.id], ['calls'])).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it('uses the nearest parameter when a closure shadows an outer default', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-shadow-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'main.lua'), `function fallback() end
function callback() end
function outer(callback)
    callback = callback or fallback
    local function captured()
        callback()
    end
    local function shadow(callback)
        callback()
    end
end
function unrelated()
    callback()
end
`);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const nodes = cg.getNodesInFile('main.lua');
      const calls = (name: string) => cg.getOutgoingEdgesFrom([nodes.find((n) => n.name === name)!.id], ['calls'])
        .map((e) => cg.getNode(e.target)!.name);
      expect(calls('captured')).toEqual(['fallback']);
      expect(calls('shadow')).toEqual([]);
      expect(calls('unrelated')).toEqual(['callback']);
    } finally {
      cg.close();
    }
  });

  it('follows a default assigned inside the capturing closure and respects same-line scopes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-inline-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'main.lua'), `function callback() end
function outer(callback) local function inner() callback() end inner() end
local pump = {}
function pump.step() end
function pump.all(step) step = step or pump.step; return step() end
function another(callback)
    local function fallback()
        callback = callback or pump.step
        callback()
    end
end
`);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const nodes = cg.getNodesInFile('main.lua');
      const calls = (name: string) => cg.getOutgoingEdgesFrom([nodes.find((n) => n.name === name)!.id], ['calls'])
        .map((e) => cg.getNode(e.target)!.qualifiedName);
      expect(calls('inner')).toEqual([]);
      expect(calls('all')).toEqual(['pump::step']);
      expect(calls('fallback')).toEqual(['pump::step']);
    } finally {
      cg.close();
    }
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
