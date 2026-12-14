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

/** What #3444's local reader gives for the two-step form, per file declaring the name (as on main). */
const main3444TwoSteps: Record<string, string[]> = { 'src/h.ts': [], 'src/api.d.ts': [], 'src/g.ts': [] };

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
        "export function threeSteps() {\n  const canvas = createCanvas();\n  const offscreen = canvas.transferControlToOffscreen();\n  const context = offscreen.getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        // #3608: the factory's call chained on directly, with no local between.
        "export function fromFactoryChained() {\n  const context = createCanvas().getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "function createOffscreen(): OffscreenCanvas {\n  return new OffscreenCanvas(1, 1);\n}\n\n" +
        "export function fromOffscreenFactory() {\n  const context = createOffscreen().getContext('2d')!;\n  context.translate(1, 2);\n}\n\n" +
        "export function fromFactoryLonger() {\n  const context = createCanvas()\n    .transferControlToOffscreen()\n    ?.getContext('2d');\n  context.translate(1, 2);\n}\n",
    });
    for (const fn of ['chained', 'twoSteps', 'annotated', 'fromFactory', 'fromParam', 'direct', 'longer', 'threeSteps', 'fromFactoryChained', 'fromOffscreenFactory', 'fromFactoryLonger']) {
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

describe('a call chained on a factory call (#3608)', () => {
  it('reads an imported factory the same way, and keeps a factory that returns a project type', async () => {
    const { graph } = await index({
      'src/viewport.ts': VIEWPORT + 'export class Surface {\n  getContext(kind: string): Viewport { return new Viewport(); }\n}\n' +
        'export function makeSurface(): Surface {\n  return new Surface();\n}\n',
      'src/canvas.ts': "export function createCanvas(): HTMLCanvasElement {\n  return document.createElement('canvas');\n}\n",
      'src/use.ts': "import { createCanvas } from './canvas';\nimport { makeSurface } from './viewport';\n" +
        "export function imported() {\n  const context = createCanvas().getContext('2d')!;\n  context.translate(1, 2);\n}\n" +
        "export function project() {\n  const context = makeSurface().getContext('2d');\n  context.translate(1, 2);\n}\n",
    });
    expect(methods(graph, 'imported')).toEqual([]);
    // A factory that returns a project type is read as before: the one `translate` by its name.
    expect(methods(graph, 'project')).toEqual(['Viewport::translate 0.7']);
  }, 90_000);
});

describe('a chained factory whose type the project may have a hand in is read as before (#3608 review)', () => {
  const SURFACE = VIEWPORT + 'export class Surface {\n  getContext(kind: string): Viewport { return new Viewport(); }\n}\n';
  it('reads a project alias of the returned type as the project\'s', async () => {
    const { graph } = await index({
      'src/viewport.ts': SURFACE,
      'src/use.ts': "import { Surface, Viewport } from './viewport';\n" +
        'type Ctx = Surface;\n' +
        'type Shape = { getContext(kind: string): Viewport };\n' +
        'function mk(): Ctx { return new Surface(); }\n' +
        'function mkShape(): Shape { return new Surface(); }\n' +
        "export function viaAlias() {\n  const context = mk().getContext('2d');\n  context.translate(1, 2);\n}\n" +
        "export function viaShape() {\n  const context = mkShape().getContext('2d');\n  context.translate(1, 2);\n}\n",
    });
    for (const fn of ['viaAlias', 'viaShape']) expect(methods(graph, fn).filter((m) => m.startsWith('Viewport::translate')), fn).toHaveLength(1);
  }, 90_000);

  it('reads the chain as before wherever the project declares the name, or the factory imports it', async () => {
    const twoAndChain = (factory: string) =>
      factory + "export function twoSteps() {\n  const canvas = createCanvas();\n  const context = canvas.getContext('2d')!;\n  context.translate(1, 2);\n}\n" +
      "export function chained() {\n  const context = createCanvas().getContext('2d')!;\n  context.translate(1, 2);\n}\n";
    const factory = "function createCanvas(): HTMLCanvasElement {\n  return document.createElement('canvas');\n}\n";
    // An alias of a DOM name in a file nothing imports, a module declaration file, or under `declare global`.
    for (const [file, text] of [
      ['src/h.ts', 'export type HTMLCanvasElement = { w: number };\n'],
      ['src/api.d.ts', 'export type HTMLCanvasElement = { w: number };\n'],
      ['src/g.ts', 'export {};\ndeclare global {\n  type HTMLCanvasElement = { w: number };\n}\n'],
    ] as const) {
      const { graph } = await index({ 'src/viewport.ts': VIEWPORT, [file]: text, 'src/a.ts': twoAndChain(factory) });
      // The local's reading is as it was (#3444); the chain keeps its name guess, as before #3608.
      expect(methods(graph, 'twoSteps'), file).toEqual(main3444TwoSteps[file]);
      expect(methods(graph, 'chained'), file).toEqual(['Viewport::translate 0.7']);
    }
    // A factory typed with an alias its file imports.
    const { graph } = await index({
      'src/viewport.ts': VIEWPORT + 'export class Surface {\n  getContext(kind: string): Viewport { return new Viewport(); }\n}\n',
      'src/types.ts': "import { Surface } from './viewport';\nexport type Ctx = Surface;\n",
      'src/a.ts': "import { Surface } from './viewport';\nimport type { Ctx } from './types';\nfunction mk(): Ctx { return new Surface(); }\n" +
        "export function chained() {\n  const context = mk().getContext('2d');\n  context.translate(1, 2);\n}\n",
    });
    expect(methods(graph, 'chained')).toEqual(['Viewport::translate 0.7']);
  }, 90_000);

  it('keeps the guess for any return type but a browser canvas, and for any call but getContext', async () => {
    const { graph } = await index({
      'src/viewport.ts': VIEWPORT + 'export class Surface {\n  getContext(kind: string): Viewport { return new Viewport(); }\n}\n' +
        'export class UsersService {\n  findAll(): void {}\n}\n',
      'src/a.ts': "import { Surface } from './viewport';\n" +
        // A type parameter of an enclosing function (#3608 review, round 4).
        "export function generic<T extends Surface>(s: T) {\n  function mk(): T { return s; }\n  const context = mk().getContext('2d');\n  context.translate(1, 2);\n}\n" +
        // An outside type whose method hands back a project module.
        "function mod(): NodeModule { return module; }\nexport function viaRequire() {\n  const svc = mod().require('./viewport');\n  svc.findAll();\n}\n" +
        // A canvas, but not its context.
        "function createCanvas(): HTMLCanvasElement { return document.createElement('canvas'); }\n" +
        "export function notContext() {\n  const box = createCanvas().getBoundingClientRect();\n  box.translate(1, 2);\n}\n",
    });
    expect(methods(graph, 'generic')).toEqual(['Viewport::translate 0.7']);
    expect(methods(graph, 'viaRequire')).toEqual(['UsersService::findAll 0.7']);
    expect(methods(graph, 'notContext')).toEqual(['Viewport::translate 0.7']);
  }, 90_000);

  it('reads a type the file imports from a package as one that may hand back a project value', async () => {
    const { graph } = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@nestjs/core': '^10.0.0' } }),
      'src/users.ts': 'export class UsersService {\n  findAll(): string[] { return []; }\n}\n',
      'src/ref.ts': "import { ModuleRef } from '@nestjs/core';\nexport function getRef(): ModuleRef {\n  throw new Error('no');\n}\n",
      'src/use.ts': "import { getRef } from './ref';\nexport function lookup() {\n  const svc = getRef().get('UsersService');\n  svc.findAll();\n}\n",
    });
    expect(methods(graph, 'lookup')).toEqual(['UsersService::findAll 0.7']);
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
