import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

describe('Lua 5.1 module exports', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it.each(['module(..., package.seeall)', 'module("position", package.seeall)'])(
    'links imported calls through %s, while keeping local functions private',
    async (moduleDeclaration) => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-module-'));
      fs.writeFileSync(path.join(root, 'position.lua'), `${moduleDeclaration}

function reset_pos()
  return 0
end

local function hidden()
  return 1
end
`);
      fs.writeFileSync(path.join(root, 'caller.lua'), `local position = require "position"

function reset_view()
  return position.reset_pos()
end

function read_hidden()
  return position.hidden()
end
`);
      cg = await CodeGraph.init(root, { index: true });

      const callerNodes = cg.getNodesInFile('caller.lua');
      const positionNodes = cg.getNodesInFile('position.lua');
      const resetView = callerNodes.find((n) => n.name === 'reset_view')!;
      const readHidden = callerNodes.find((n) => n.name === 'read_hidden')!;
      const resetPos = positionNodes.find((n) => n.name === 'reset_pos')!;
      const hidden = positionNodes.find((n) => n.name === 'hidden')!;
      expect([resetView, readHidden, resetPos, hidden].every(Boolean)).toBe(true);

      const imports = cg.getOutgoingEdgesFrom(callerNodes.map((n) => n.id), ['imports']);
      expect(imports.some((e) => cg!.getNode(e.target)?.filePath === 'position.lua')).toBe(true);
      expect(cg.getCallees(resetView.id).map(({ node }) => node.id)).toContain(resetPos.id);
      expect(cg.getCallers(resetPos.id).map(({ node }) => node.id)).toContain(resetView.id);
      expect(cg.getCallees(readHidden.id).map(({ node }) => node.id)).not.toContain(hidden.id);
    },
  );

  it('follows the required file, and does not export locals or functions before module()', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-module-'));
    fs.writeFileSync(path.join(root, 'position.lua'), `function before() return 0 end
module(...)
function reset_pos() return 0 end
local function hidden() return 1 end
`);
    fs.writeFileSync(path.join(root, 'other.lua'), `local M = {}
function M.reset_pos() return 2 end
function M.hidden() return 3 end
function M.before() return 4 end
return M
`);
    fs.writeFileSync(path.join(root, 'caller.lua'), `local pos = require "position"
function reset_view() return pos.reset_pos() end
function read_hidden() return pos.hidden() end
function read_before() return pos.before() end
`);
    cg = await CodeGraph.init(root, { index: true });
    const named = (file: string, name: string) => cg!.getNodesInFile(file).find((n) => n.name === name)!;
    const callees = (name: string) => cg!.getCallees(named('caller.lua', name).id).map(({ node }) => node.id);
    expect(callees('reset_view')).toEqual([named('position.lua', 'reset_pos').id]);
    expect(callees('read_hidden')).toEqual([]);
    expect(callees('read_before')).toEqual([]);
  });

  it('uses a locally shadowed require only inside its function', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-module-'));
    for (const name of ['position', 'alternate']) {
      fs.writeFileSync(path.join(root, `${name}.lua`), `module(..., package.seeall)\nfunction reset_pos() return 0 end\n`);
    }
    fs.writeFileSync(path.join(root, 'caller.lua'), `local pos = require "position"
function before() return pos.reset_pos() end
function inside()
  local pos = require "alternate"
  return pos.reset_pos()
end
function after() return pos.reset_pos() end
`);
    cg = await CodeGraph.init(root, { index: true });
    const named = (file: string, name: string) => cg!.getNodesInFile(file).find((n) => n.name === name)!;
    const target = (name: string) => cg!.getCallees(named('caller.lua', name).id).map(({ node }) => node.filePath);
    expect(target('before')).toEqual(['position.lua']);
    expect(target('inside')).toEqual(['alternate.lua']);
    expect(target('after')).toEqual(['position.lua']);
  });

  it.each([
    ['after module()', 'module(...); local function hidden() return 1 end; function visible() return 2 end'],
    ['at the beginning of a line', 'module(...)\nlocal function hidden() return 1 end; function visible() return 2 end'],
  ])('keeps a local function private %s', async (_label, declarations) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-module-'));
    fs.writeFileSync(path.join(root, 'position.lua'), `${declarations}\n`);
    fs.writeFileSync(path.join(root, 'caller.lua'), `local position = require "position"\nfunction read_hidden() return position.hidden() end\nfunction read_visible() return position.visible() end\n`);
    cg = await CodeGraph.init(root, { index: true });
    const named = (name: string) => cg!.getNodesInFile('caller.lua').find((n) => n.name === name)!;
    expect(cg.getCallees(named('read_hidden').id)).toEqual([]);
    expect(cg.getCallees(named('read_visible').id).map(({ node }) => node.name)).toEqual(['visible']);
  });

  it.each([
    ['a block comment', '--[=[\nmodule(..., package.seeall)\n]=]'],
    ['a long string', 'local example = [=[\nmodule(..., package.seeall)\n]=]'],
    ['a nested function', 'local function setup()\n  module(..., package.seeall)\nend'],
    ['a different module name', 'module("other", package.seeall)'],
  ])('does not treat %s as the required module declaration', async (_label, declaration) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-module-'));
    fs.writeFileSync(path.join(root, 'position.lua'), `${declaration}\nfunction reset_pos() return 0 end\n`);
    fs.writeFileSync(path.join(root, 'caller.lua'), `local position = require "position"\nfunction reset_view() return position.reset_pos() end\n`);
    cg = await CodeGraph.init(root, { index: true });
    const caller = cg.getNodesInFile('caller.lua').find((n) => n.name === 'reset_view')!;
    expect(cg.getCallees(caller.id)).toEqual([]);
  });

  it('refreshes the link when a module declaration is removed and restored on sync', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-module-'));
    const position = path.join(root, 'position.lua');
    const writePosition = (declaration: string) => fs.writeFileSync(position, `${declaration}\nfunction reset_pos() return 0 end\n`);
    writePosition('module(..., package.seeall)');
    fs.writeFileSync(path.join(root, 'caller.lua'), `local position = require "position"\nfunction reset_view() return position.reset_pos() end\n`);
    cg = await CodeGraph.init(root, { index: true });
    const callees = () => {
      const caller = cg!.getNodesInFile('caller.lua').find((n) => n.name === 'reset_view')!;
      return cg!.getCallees(caller.id).map(({ node }) => node.name);
    };
    expect(callees()).toEqual(['reset_pos']);
    writePosition('-- no module declaration');
    await cg.sync();
    expect(callees()).toEqual([]);
    writePosition('module(..., package.seeall)');
    await cg.sync();
    expect(callees()).toEqual(['reset_pos']);
  });
});
