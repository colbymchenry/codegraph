/**
 * A TS local that a call of a member fills in, `const s = m.make()`, with no
 * type written, has the type that member says it returns (#3422), as a local
 * a function's or a static factory's call fills in already has: `s.area()` is
 * then `Shape`'s, where it used to link only when `area` was the one method
 * of that name in the project. Read only where that is exact: the receiver's
 * binding types it (an annotation or a `new`), its type declares the member
 * once (an instance method, an interface method, or a function-typed
 * property), not generic, with a return type that is one type. Anything else
 * is read as before, and a sync re-reads the call when a file the type was
 * read from changes.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ts-member-results-'));
  roots.push(root);
  write(root, files);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { graph, root };
}

/** What the function `name` calls that is a method named `method`: `Owner::method (file:line) confidence`. */
function calls(graph: CodeGraph, name: string, method: string): string[] {
  const from = graph.getNodesByKind('function').find((n) => n.name === name);
  expect(from, `${name} should be indexed`).toBeDefined();
  return graph.getOutgoingEdges(from!.id).filter((e) => e.kind === 'calls')
    .map((e) => ({ e, t: graph.getNode(e.target)! }))
    .filter(({ t }) => t.kind === 'method' && t.name === method)
    .map(({ e, t }) => `${t.qualifiedName} (${t.filePath}:${t.startLine}) ${e.metadata?.confidence}`)
    .sort();
}

/** The issue's project. */
const SHAPES =
  'export interface Shape {\n\tarea(): number;\n}\n' +
  'export class Maker {\n\tmake(): Shape {\n\t\treturn {area: () => 1};\n\t}\n}\n' +
  'export interface MakerApi {\n\tmake(): Shape;\n}\n' +
  'export type MakerFn = {\n\tmake: () => Shape;\n};\n';
const OTHER = 'export class Circle {\n\tarea(): number {\n\t\treturn 1;\n\t}\n}\n';
const USE =
  "import {Maker, type MakerApi, type MakerFn, type Shape} from './shapes';\n\n" +
  'export function viaClass(m: Maker) {\n\tconst s = m.make();\n\treturn s.area();\n}\n' +
  'export function viaInterface(m: MakerApi) {\n\tconst s = m.make();\n\treturn s.area();\n}\n' +
  'export function viaProperty(m: MakerFn) {\n\tconst s = m.make();\n\treturn s.area();\n}\n' +
  'export function annotated(m: MakerFn) {\n\tconst s: Shape = m.make();\n\treturn s.area();\n}\n';

describe('a local a member call fills in takes the type the member returns (#3422)', () => {
  it('links the call on it to that type, beside another method of the name', async () => {
    const { graph } = await index({ 'src/shapes.ts': SHAPES, 'src/other.ts': OTHER, 'src/use.ts': USE });
    for (const fn of ['viaClass', 'viaInterface', 'viaProperty', 'annotated']) {
      expect(calls(graph, fn, 'area'), fn).toEqual(['Shape::area (src/shapes.ts:2) 0.9']);
    }
    // The member call itself is linked as it was.
    expect(calls(graph, 'viaClass', 'make')).toEqual(['Maker::make (src/shapes.ts:5) 0.9']);
    expect(calls(graph, 'viaInterface', 'make')).toEqual(['MakerApi::make (src/shapes.ts:10) 0.9']);
    expect(calls(graph, 'viaProperty', 'make')).toEqual(['MakerFn::make (src/shapes.ts:13) 0.9']);
  });

  it('reads an inherited method, a function-typed property of an interface, a `new`, an alias of a class and a type beside null', async () => {
    const { graph } = await index({
      'src/shapes.ts': SHAPES +
        'export class SubMaker extends Maker {\n\tother(): void {}\n}\n' +
        'export interface PropApi {\n\tmake: () => Shape;\n}\n' +
        'export type MakerAlias = Maker;\n' +
        'export class Finder {\n\tfind(id: number): Shape | null {\n\t\treturn null;\n\t}\n}\n' +
        'export class Box<T> {\n\tshape(): Shape {\n\t\treturn {area: () => 1};\n\t}\n}\n',
      'src/other.ts': OTHER,
      'src/use.ts':
        "import {Maker, SubMaker, Finder, Box, type PropApi, type MakerAlias} from './shapes';\n" +
        'export function inherited(m: SubMaker) {\n\tconst s = m.make();\n\treturn s.area();\n}\n' +
        'export function property(m: PropApi) {\n\tconst s = m.make();\n\treturn s.area();\n}\n' +
        'export function made() {\n\tconst m = new Maker();\n\tconst s = m.make();\n\treturn s.area();\n}\n' +
        'export function aliased(m: MakerAlias) {\n\tconst s = m.make();\n\treturn s.area();\n}\n' +
        'export function nullable(f: Finder) {\n\tconst s = f.find(1);\n\treturn s!.area();\n}\n' +
        'export function withArguments(b: Box<number>) {\n\tconst s = b.shape();\n\treturn s.area();\n}\n',
    });
    for (const fn of ['inherited', 'property', 'made', 'aliased', 'nullable', 'withArguments']) {
      expect(calls(graph, fn, 'area'), fn).toEqual(['Shape::area (src/shapes.ts:2) 0.9']);
    }
  });

  it('reads what the member says of its result, and nothing where it says nothing', async () => {
    const { graph } = await index({
      'src/shapes.ts': SHAPES +
        'export class Circle2 {\n\tarea(): number {\n\t\treturn 2;\n\t}\n}\n' +
        'export class Loose<T> {\n' +
        '\tover(): Shape;\n\tover(x: number): Circle2;\n\tover(x?: number): Shape | Circle2 {\n\t\treturn null as any;\n\t}\n' +
        '\tgeneric<U>(x: U): U {\n\t\treturn x;\n\t}\n' +
        '\teither(): Shape | Circle2 {\n\t\treturn null as any;\n\t}\n' +
        '\tmany(): Shape[] {\n\t\treturn [];\n\t}\n' +
        '\tparameter(): T {\n\t\treturn null as any;\n\t}\n' +
        '\tget accessor(): Shape {\n\t\treturn null as any;\n\t}\n' +
        '\tself(): this {\n\t\treturn this;\n\t}\n' +
        '\tstatic fixed(): Shape {\n\t\treturn null as any;\n\t}\n' +
        '\tuntyped() {\n\t\treturn null as any;\n\t}\n' +
        '}\n' +
        'export type LooseFn = {\n\tgeneric: <U>(x: U) => U;\n\tover(): Shape;\n\tover(x: number): Circle2;\n\tnamed: Handler;\n};\n' +
        'export type Handler = () => Shape;\n',
      'src/other.ts': OTHER,
      'src/use.ts':
        "import {Loose, type LooseFn, type Shape} from './shapes';\n" +
        'export function overloaded(m: Loose<Shape>) {\n\tconst s = m.over();\n\treturn s.area();\n}\n' +
        'export function generic(m: Loose<Shape>, x: Shape) {\n\tconst s = m.generic(x);\n\treturn s.area();\n}\n' +
        'export function either(m: Loose<Shape>) {\n\tconst s = m.either();\n\treturn s.area();\n}\n' +
        'export function many(m: Loose<Shape>) {\n\tconst s = m.many();\n\treturn s.area();\n}\n' +
        'export function parameter(m: Loose<Shape>) {\n\tconst s = m.parameter();\n\treturn s.area();\n}\n' +
        'export function accessor(m: Loose<Shape>) {\n\tconst s = m.accessor();\n\treturn s.area();\n}\n' +
        'export function self(m: Loose<Shape>) {\n\tconst s = m.self();\n\treturn s.area();\n}\n' +
        'export function fixed(m: Loose<Shape>) {\n\tconst s = m.fixed();\n\treturn s.area();\n}\n' +
        'export function untyped(m: Loose<Shape>) {\n\tconst s = m.untyped();\n\treturn s.area();\n}\n' +
        'export function chained(m: Loose<Shape>) {\n\tconst s = m.self().either();\n\treturn s.area();\n}\n' +
        'export function aliasGeneric(m: LooseFn, x: Shape) {\n\tconst s = m.generic(x);\n\treturn s.area();\n}\n' +
        'export function aliasOverloaded(m: LooseFn) {\n\tconst s = m.over();\n\treturn s.area();\n}\n' +
        'export function aliasNamed(m: LooseFn) {\n\tconst s = m.named();\n\treturn s.area();\n}\n' +
        'export function unknownReceiver(m: any) {\n\tconst s = m.make();\n\treturn s.area();\n}\n',
    });
    const shape = 'Shape::area (src/shapes.ts:2) 0.9';
    const circle = 'Circle2::area (src/shapes.ts:16) 0.9';
    const read = (names: string[]) => Object.fromEntries(names.map((fn) => [fn, calls(graph, fn, 'area')]));
    expect(read(['overloaded', 'generic', 'either', 'many', 'parameter', 'accessor', 'self', 'fixed', 'untyped', 'chained',
      'aliasGeneric', 'aliasOverloaded', 'aliasNamed', 'unknownReceiver'])).toEqual({
      overloaded: [shape], generic: [shape], either: [circle, shape], many: [], parameter: [shape], accessor: [], self: [], fixed: [], untyped: [], chained: [circle, shape],
      aliasGeneric: [shape], aliasOverloaded: [shape], aliasNamed: [shape], unknownReceiver: [],
    });
  });

  it('still takes the one method of the name when the project has no other', async () => {
    const { graph } = await index({ 'src/shapes.ts': SHAPES, 'src/use.ts': USE });
    for (const fn of ['viaClass', 'viaInterface', 'viaProperty', 'annotated']) {
      expect(calls(graph, fn, 'area').map((c) => c.replace(/ [\d.]+$/, '')), fn).toEqual(['Shape::area (src/shapes.ts:2)']);
    }
  });

  it('a sync re-reads the call when the file declaring the member changes what it returns', async () => {
    const files = {
      'src/shapes.ts': SHAPES + 'export interface Solid {\n\tarea(): number;\n}\n',
      'src/other.ts': OTHER,
      'src/use.ts': "import {Maker} from './shapes';\nexport function run(m: Maker) {\n\tconst s = m.make();\n\treturn s.area();\n}\n",
    };
    const { graph, root } = await index(files);
    expect(calls(graph, 'run', 'area')).toEqual(['Shape::area (src/shapes.ts:2) 0.9']);
    const edited = files['src/shapes.ts'].replace('make(): Shape {', 'make(): Solid {');
    write(root, { 'src/shapes.ts': edited });
    await graph.sync();
    const synced = calls(graph, 'run', 'area');
    expect(synced).toEqual(['Solid::area (src/shapes.ts:16) 0.9']);
    const fresh = await index({ ...files, 'src/shapes.ts': edited });
    expect(calls(fresh.graph, 'run', 'area')).toEqual(synced);
  }, 90_000);
});
