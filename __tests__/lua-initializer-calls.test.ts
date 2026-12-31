/**
 * Calls in the value of a file-level Lua assignment (#3946). `local x = f()`,
 * a table's entries and a function handed to a wrapper were never walked, so
 * only a call written as a statement, or inside a function with a name, had an
 * edge. The calls belong to the variable declared, as in Python, Go and Rust
 * (#693), and to the file when the assignment declares none.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

const ASSIGNMENTS = `local function target() end
local function wrap(callback) return callback end
local handlers, key = {}, "action"

local value = target()
local settings = {color = target()}
local run = wrap(function() target() end)
handlers[key] = function() target() end
local function control() target() end
local first, second = 1, target()
handlers.size = target()
local fixed <const>, after = 1, target()
local loaded = require(target())
`;

const MENU = `local function clicked() end
local named = {action = function() clicked() end}
local positional = {function() clicked() end}
local nested = {{"Add", function() clicked() end}}
local keyed = {sub = {function() clicked() end}, [clicked()] = 1}
`;

const REQUIRES = `local a = require("app.a")
local function cb() end
local list = {cb, on = cb}
local made = a.new({done = cb})
`;

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lua-init-'));
  fs.writeFileSync(path.join(root, 'assignments.lua'), ASSIGNMENTS);
  fs.writeFileSync(path.join(root, 'menu.lua'), MENU);
  fs.writeFileSync(path.join(root, 'menu.luau'), MENU.replaceAll('clicked', 'pressed'));
  cg = CodeGraph.initSync(root);
  await cg.indexAll();
});

afterAll(() => {
  cg?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** `<caller>:<line>` of every call that reaches the function `name`. */
function callers(name: string): string[] {
  const fn = cg.getNodesByName(name).find((n) => n.kind === 'function')!;
  return cg
    .getIncomingEdges(fn.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => `${cg.getNode(e.source)!.name}:${e.line}`)
    .sort();
}

describe('calls in the value of a file-level Lua assignment', () => {
  it('links a call in a value, a table field, a wrapped function and a computed key', () => {
    expect(callers('target')).toEqual([
      'after:12',
      'assignments.lua:11',
      'assignments.lua:8',
      'control:9',
      'loaded:13',
      'run:7',
      'second:10',
      'settings:6',
      'value:5',
    ]);
  });

  it('links a call in a table entry with or without a name, once', () => {
    expect(callers('clicked')).toEqual(['action:2', 'keyed:5', 'keyed:5', 'nested:4', 'positional:3']);
    expect(callers('pressed')).toEqual(['action:2', 'keyed:5', 'keyed:5', 'nested:4', 'positional:3']);
  });

  it('keeps a require an import, and captures each function value once', async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['lua']);
    const result = new TreeSitterExtractor('requires.lua', REQUIRES, 'lua').extract();
    const refs = result.unresolvedReferences;
    expect(refs.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName)).toEqual(['a.new']);
    const names = new Map(result.nodes.map((n) => [n.id, n.name]));
    expect(refs.filter((r) => r.referenceName === 'cb').map((r) => names.get(r.fromNodeId)).sort()).toEqual(['list', 'made']);
  });
});
