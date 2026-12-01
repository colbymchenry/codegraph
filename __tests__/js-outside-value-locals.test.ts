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
