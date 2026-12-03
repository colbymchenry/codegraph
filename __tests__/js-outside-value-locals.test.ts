/**
 * A TS/JS local that holds a value from outside the project calls no project
 * method, however the value got there (#3444, after #2947): through a chain
 * of calls (`document.createElement('canvas').getContext('2d')!`), through
 * another local with no type written (`const canvas =
 * document.createElement('canvas')`), or out of a project function that says
 * it returns a type no project file declares (`createCanvas():
 * HTMLCanvasElement`). `context.translate()` on such a local is the DOM's,
 * not the project's only `translate`. A value the project may have had a hand
 * in is read as before.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

async function index(files: Record<string, string>): Promise<{ graph: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-js-outside-locals-'));
  roots.push(root);
  write(root, files);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { graph, root };
}

/** The methods the function `name` calls: `Owner::method confidence`. */
function methods(graph: CodeGraph, name: string): string[] {
  const from = graph.getNodesByKind('function').find((n) => n.name === name);
  expect(from, `${name} should be indexed`).toBeDefined();
  return graph.getOutgoingEdges(from!.id).filter((e) => e.kind === 'calls')
    .map((e) => ({ e, t: graph.getNode(e.target)! }))
    .filter(({ t }) => t.kind === 'method')
    .map(({ e, t }) => `${t.qualifiedName} ${e.metadata?.confidence}`)
    .sort();
}

const VIEWPORT = 'export class Viewport {\n  translate(x: number, y: number): number { return x + y; }\n}\n';

describe('a local holding a DOM value reached in more than one step (#3444)', () => {
  it('calls no project method of the name', async () => {
    const { graph } = await index({
      'src/a.ts': VIEWPORT + '\n' +
        "export function chained() {\n  const context = document.createElement('canvas').getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "export function twoSteps() {\n  const canvas = document.createElement('canvas');\n  const context = canvas.getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "export function annotated() {\n  const context: CanvasRenderingContext2D = document.createElement('canvas').getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "function createCanvas(): HTMLCanvasElement {\n  return document.createElement('canvas');\n}\n\n" +
        "export function fromFactory() {\n  const canvas = createCanvas();\n  const context = canvas.getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "export function fromParam(canvas: HTMLCanvasElement) {\n  const context = canvas.getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "export function direct() {\n  const canvas = document.createElement('canvas');\n  canvas.translate(1, 2);\n}\n\n" +
        "export function longer() {\n  const context = document\n    .createElement('canvas')\n    .transferControlToOffscreen()\n    .getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "export function threeSteps() {\n  const canvas = createCanvas();\n  const offscreen = canvas.transferControlToOffscreen();\n  const context = offscreen.getContext('2d')!;\n  context.translate(1, 2);\n}\n",
    });
    for (const fn of ['chained', 'twoSteps', 'annotated', 'fromFactory', 'fromParam', 'direct', 'longer', 'threeSteps']) {
      expect(methods(graph, fn), fn).toEqual([]);
    }
  });

  it('reads a factory in another file, and a sync re-reads the call when that file changes what it returns', async () => {
    const files = {
      'src/viewport.ts': VIEWPORT + 'export class Surface {\n  getContext(kind: string): Viewport { return new Viewport(); }\n}\n',
      'src/canvas.ts': "export function createCanvas(): HTMLCanvasElement {\n  return document.createElement('canvas');\n}\n",
      'src/use.ts': "import { createCanvas } from './canvas';\nexport function run() {\n  const canvas = createCanvas();\n  const context = canvas.getContext('2d');\n  context.translate(1, 2);\n}\n",
    };
    const { graph, root } = await index(files);
    expect(methods(graph, 'run')).toEqual([]);
    const edited = "import { Surface } from './viewport';\nexport function createCanvas(): Surface {\n  return new Surface();\n}\n";
    write(root, { 'src/canvas.ts': edited });
    await graph.sync();
    const synced = methods(graph, 'run');
    // `context` is now a project method's result on a call-valued local, which nothing types: the one `translate` by its name.
    expect(synced).toEqual(['Surface::getContext 0.9', 'Viewport::translate 0.7']);
    const fresh = await index({ ...files, 'src/canvas.ts': edited });
    expect(methods(fresh.graph, 'run')).toEqual(synced);
  }, 90_000);
});

describe('a value the project may have had a hand in is read as before', () => {
  it('keeps a typed project value, a project function\'s result and a member\'s', async () => {
    const { graph } = await index({
      'src/a.ts': 'export class Viewport {\n  translate(x: number, y: number): number { return x + y; }\n  clone(): Viewport { return new Viewport(); }\n}\n' +
        'export function makeViewport(): Viewport { return new Viewport(); }\n' +
        'export function made() {\n  const v = new Viewport();\n  v.translate(1, 2);\n}\n' +
        'export function returned() {\n  const v = makeViewport();\n  v.translate(1, 2);\n}\n' +
        'export function member() {\n  const v = makeViewport();\n  const copy = v.clone();\n  copy.translate(1, 2);\n}\n',
    });
    expect(methods(graph, 'made')).toEqual(['Viewport::translate 0.9']);
    expect(methods(graph, 'returned')).toEqual(['Viewport::translate 0.9']);
    // `copy` is filled in by a call on a local that is itself call-valued, which nothing types: the guess stays.
    expect(methods(graph, 'member')).toEqual(['Viewport::clone 0.9', 'Viewport::translate 0.7']);
  });

  it('keeps the guess where a link of the chain is handed a project class, or the value is reassigned', async () => {
    const { graph } = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { 'some-di': '^1.0.0' } }),
      'src/a.ts': VIEWPORT +
        "import { container } from 'some-di';\n" +
        'declare function wrap(value: unknown): any;\n' +
        'export function lookedUp() {\n  const v = container.scope().get(Viewport);\n  v.translate(1, 2);\n}\n' +
        "export function reassigned() {\n  let canvas = document.createElement('canvas');\n  canvas = wrap(canvas);\n  const context = canvas.getContext('2d');\n  context.translate(1, 2);\n}\n" +
        'export function onWindow() {\n  const v = window.makeViewport();\n  v.translate(1, 2);\n}\n' +
        'export function withArguments() {\n  const box = makeBox();\n  const v = box.take();\n  v.translate(1, 2);\n}\n' +
        'declare const Outside: any;\n' +
        'export function makeBox(): Holder<Viewport> {\n  return Outside.box();\n}\n',
      // A file that binds `document` itself calls what that holds.
      'src/own.ts':
        'export interface Doc {\n  open(): unknown;\n}\n' +
        'export function ownDocument(document: Doc) {\n  const v = document.open();\n  v.translate(1, 2);\n}\n',
    });
    for (const fn of ['lookedUp', 'reassigned', 'onWindow', 'withArguments']) {
      expect(methods(graph, fn), fn).toEqual(['Viewport::translate 0.7']);
    }
    expect(methods(graph, 'ownDocument')).toEqual(['Doc::open 0.9', 'Viewport::translate 0.7']);
  });
});

describe('a DOM-valued local reassigned before its call (#3607)', () => {
  it('keeps the browser value suppressed until an assignment to that binding', async () => {
    const { graph } = await index({
      'src/a.js': 'export class Viewport { translate() {} }\n' +
        'function makeViewport() { return new Viewport(); } class Other { translate() {} }\n' +
        "export function changed() { let v = document.createElement('canvas'); v = makeViewport(); v.translate(); }\n" +
        "export function unchanged() { let v = document.createElement('canvas'); v.translate(); }\n" +
        "export function afterCall() { let v = document.createElement('canvas'); v.translate(); v = makeViewport(); }\n" +
        "export function propertyOnly() { let v = document.createElement('canvas'); v.title = 'x'; v.translate(); }\n" +
        "export function shadowed() { let v = document.createElement('canvas'); { let v = makeViewport(); v = makeViewport(); } v.translate(); }\n" +
        "export function commentOnly() { let v = document.createElement('canvas'); /* v = makeViewport(); */ v.translate(); }\n" +
        "export function falseBlock() { let v = document.createElement('canvas'); if (false) { v = makeViewport(); } v.translate(); }\n" +
        "export function falseSingle() { let v = document.createElement('canvas'); if (false) v = makeViewport(); v.translate(); }\n" +
        "export function closureOnly() { let v = document.createElement('canvas'); const later = () => { v = makeViewport(); }; v.translate(); }\n" +
        "export function otherCase() { let v = document.createElement('canvas'); switch (2) { case 1: console.log('x'); v = makeViewport(); break; case 2: v.translate(); } }\n" +
        "export function outsideAgain() { let v = document.createElement('canvas'); v = document.createElement('canvas'); v.translate(); }\n" +
        "export function replacedTwice() { let v = document.createElement('canvas'); v = makeViewport(); v = document.createElement('canvas'); v.translate(); }\n" +
        "export function unknownValue() { let v = document.createElement('canvas'); v = unknown(); v.translate(); }\n" +
        "export function unrelatedType() { let v = document.createElement('canvas'); v = new Other(); v.translate(); }\n" +
        "export function deferCall() { let v = document.createElement('canvas'); v = makeViewport(); return () => v.translate(); }\n" +
        "export function changedBeforeNestedCall() { let v = document.createElement('canvas'); v = makeViewport(); { v.translate(); } }\n",
    });
    expect(methods(graph, 'changed')).toEqual(['Viewport::translate 0.9']);
    expect(methods(graph, 'changedBeforeNestedCall')).toEqual([]);
    expect(methods(graph, 'unrelatedType')).toEqual(['Other::translate 0.9']);
    for (const fn of ['unchanged', 'afterCall', 'propertyOnly', 'shadowed', 'commentOnly', 'falseBlock', 'falseSingle', 'closureOnly', 'otherCase', 'outsideAgain', 'replacedTwice', 'unknownValue', 'deferCall']) expect(methods(graph, fn), fn).toEqual([]);
  });
});

describe('sync of a DOM-valued local that is reassigned (#3607)', () => {
  it('updates the assigned type when an imported factory changes', async () => {
    const view = "export class Viewport { translate() {} }\n";
    const factory = (value: string) => view + `export function makeViewport() { return ${value}; }\n`;
    const run = "import { makeViewport } from './factory.js';\n" +
      "export function run() { let v = document.createElement('canvas'); v = makeViewport(); v.translate(); }\n";
    const path = 'src/factory.js';
    const { graph, root } = await index({ 'src/a.js': run, [path]: factory('new Viewport()') });
    expect(methods(graph, 'run')).toEqual(['Viewport::translate 0.9']);
    write(root, { [path]: factory("document.createElement('canvas')") });
    await graph.sync();
    const freshOutside = await index({ 'src/a.js': run, [path]: factory("document.createElement('canvas')") });
    expect(methods(graph, 'run')).toEqual(methods(freshOutside.graph, 'run'));
    expect(methods(graph, 'run')).toEqual([]);
    write(root, { [path]: factory('new Viewport()') });
    await graph.sync();
    expect(methods(graph, 'run')).toEqual(['Viewport::translate 0.9']);
  });

  it('agrees with a fresh index after adding and removing the assignment', async () => {
    const prefix = "export class Viewport { translate() {} }\nfunction makeViewport() { return new Viewport(); }\n";
    const body = (assignment: string) =>
      prefix + "export function run() {\n  let v = document.createElement('canvas');\n" + assignment + "  v.translate();\n}\n";
    const path = 'src/a.js';
    const { graph, root } = await index({ [path]: body('') });
    expect(methods(graph, 'run')).toEqual([]);
    write(root, { [path]: body('  v = makeViewport();\n') });
    await graph.sync();
    expect(methods(graph, 'run')).toEqual(['Viewport::translate 0.9']);
    const fresh = await index({ [path]: body('  v = makeViewport();\n') });
    expect(methods(fresh.graph, 'run')).toEqual(methods(graph, 'run'));
    write(root, { [path]: body('') });
    await graph.sync();
    expect(methods(graph, 'run')).toEqual([]);
  }, 90_000);
});
