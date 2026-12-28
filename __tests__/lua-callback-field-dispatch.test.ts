/**
 * Lua tables can hold callbacks in fields — set by a constructor, a module
 * initializer, or a table argument — and invoke them later. Static extraction
 * sees `w.on_click()` / `callbacks.activate_target()` with no callable target;
 * this pass links each dispatcher to the functions wired into that field.
 *
 * Issue: https://github.com/colbymchenry/codegraph/issues/3943
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import type { Edge } from '../src/types';

const WIDGET_FILES: Record<string, string> = {
  'widget.lua': `local Widget = {}
function Widget.new(callback)
  local w = {}
  w.on_click = callback
  return w
end
function Widget.click(w)
  w.on_click()
end
return Widget
`,
  'main.lua': `local Widget = require "widget"
local function save() end
local function cancel() end
Widget.click(Widget.new(save))
Widget.click(Widget.new(cancel))
`,
};

const MAPPER_FILES: Record<string, string> = {
  'mapper.lua': `local M = {}
local callbacks = {}

function M.init(options)
  callbacks.activate_target = options.activate_target
end

function M.run()
  callbacks.activate_target()
end

return M
`,
  'main.lua': `local mapper = require "mapper"
local function activate_map_target() end

mapper.init {activate_target = activate_map_target}
mapper.run()
`,
};

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function synthEdges(cg: CodeGraph, fromName: string): Edge[] {
  const nodes = cg.getNodesByName(fromName).filter((n) => n.language === 'lua' || n.language === 'luau');
  const out: Edge[] = [];
  for (const n of nodes) {
    for (const e of cg.getOutgoingEdgesFrom([n.id])) {
      if (e.kind === 'calls' && e.metadata?.synthesizedBy === 'lua-func-field') out.push(e);
    }
  }
  return out;
}

function targetNames(cg: CodeGraph, edges: Edge[]): string[] {
  return edges
    .map((e) => cg.getNode(e.target)?.name)
    .filter((n): n is string => !!n)
    .sort();
}

describe('Lua callback field dispatch (#3943)', () => {
  describe('constructor-stored callback', () => {
    let root = '';
    let cg: CodeGraph;

    beforeAll(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-cb-widget-'));
      writeFiles(root, WIDGET_FILES);
      cg = await CodeGraph.init(root, { index: true });
    });

    afterAll(() => {
      cg?.close();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it('links Widget.click to save and cancel via on_click', () => {
      const click = cg.getNodesByName('click').find((n) => n.filePath.endsWith('widget.lua'));
      expect(click).toBeDefined();
      const edges = synthEdges(cg, 'click');
      expect(targetNames(cg, edges)).toEqual(['cancel', 'save']);
    });

    it('getCallees(click) lists save and cancel', () => {
      const click = cg.getNodesByName('click').find((n) => n.filePath.endsWith('widget.lua'))!;
      const names = cg.getCallees(click.id).map((c) => c.node.name).sort();
      expect(names).toEqual(['cancel', 'save']);
    });
  });

  describe('module table initializer', () => {
    let root = '';
    let cg: CodeGraph;

    beforeAll(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-cb-mapper-'));
      writeFiles(root, MAPPER_FILES);
      cg = await CodeGraph.init(root, { index: true });
    });

    afterAll(() => {
      cg?.close();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it('links M.run to activate_map_target via callbacks.activate_target', () => {
      const run = cg.getNodesByName('run').find((n) => n.filePath.endsWith('mapper.lua'));
      expect(run).toBeDefined();
      const edges = synthEdges(cg, 'run');
      expect(targetNames(cg, edges)).toEqual(['activate_map_target']);
    });
  });
});