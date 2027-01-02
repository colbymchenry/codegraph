/**
 * A TypeScript or JavaScript method call goes to the method of its receiver's
 * type, read from what the project declares: annotations, JSDoc, constructor
 * calls, what functions return, fields, chains, and the signature a callback
 * is passed to. One on a value of the language's or a library's is to none of
 * the project's methods, however few are named like it, and a sync reads a
 * call again when a file its type came from changes
 * (see src/resolution/js-receiver-types.ts).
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ts-typed-'));
  roots.push(root);
  write(root, files);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { graph, root };
}

/** Every call in `file` of something named `method`, by line: `3 Owner::method`. */
function calls(graph: CodeGraph, file: string, method: string): string[] {
  return graph.getNodesInFile(file).flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'calls' && e.metadata?.synthesizedBy === undefined)
    .map((e) => ({ line: e.line!, to: graph.getNode(e.target)! }))
    .filter(({ to }) => to.name === method)
    .sort((a, b) => a.line - b.line || a.to.startLine - b.to.startLine)
    .map(({ line, to }) => `${line} ${to.qualifiedName}`);
}

/** The same, of calls to any method, with how sure each is. */
function sure(graph: CodeGraph, file: string): string[] {
  return graph.getNodesInFile(file).flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'calls' && e.metadata?.synthesizedBy === undefined)
    .map((e) => ({ line: e.line!, to: graph.getNode(e.target)!, confidence: e.metadata?.confidence }))
    .filter(({ to }) => to.kind === 'method')
    .sort((a, b) => a.line - b.line || a.to.startLine - b.to.startLine)
    .map(({ line, to, confidence }) => `${line} ${to.qualifiedName} ${confidence}`);
}

/** Two classes that both have `send`, and what makes them. */
const MAIL = `
export class Receipt {
  print(): void {}
}
export class Mail {
  receipts: Receipt[] = [];
  last?: Receipt;
  send(): Receipt { return new Receipt(); }
  to(name: string): this { return this; }
  get draft(): Mail { return this; }
  static blank() { return new Mail(); }
}
export class Letter extends Mail {}
export class Parcel {
  send(): void {}
  print(): void {}
}
export function makeMail() { return new Mail(); }
export async function fetchMail(): Promise<Mail> { return new Mail(); }
export function withMail(use: (mail: Mail, other: Parcel) => void): void { use(new Mail(), new Parcel()); }
export type Handler<T> = (value: T) => void;
export function each<T>(items: T[], use: Handler<T>): void { for (const item of items) use(item); }
export const box = new Map<string, Mail>();
`.trimStart();

/** The calls of `send` that `body` makes, its first line counted as 1. */
async function sends(body: string, extra: Record<string, string> = {}, method = 'send'): Promise<string[]> {
  const { graph } = await index({
    'mail.ts': MAIL,
    'use.ts': `import { Mail, Letter, Parcel, Receipt, makeMail, fetchMail, withMail, each, box } from './mail'; ${body}`,
    ...extra,
  });
  return calls(graph, 'use.ts', method);
}

describe('a TypeScript call is to the method of its receiver\'s type', () => {
  it('takes an annotation, a subclass\'s included', async () => {
    expect(await sends('export function f(a: Letter, b?: Mail | null, c: Parcel) {\n  a.send();\n  b?.send();\n  b!.send();\n  c.send();\n}'))
      .toEqual(['2 Mail::send', '3 Mail::send', '4 Mail::send', '5 Parcel::send']);
  });

  it('takes what a function returns, written or not, awaited or not', async () => {
    expect(await sends('export async function f() {\n  makeMail().send();\n  const a = await fetchMail();\n  a.send();\n  (await fetchMail()).send();\n  Mail.blank().send();\n}'))
      .toEqual(['2 Mail::send', '4 Mail::send', '5 Mail::send', '6 Mail::send']);
  });

  it('follows a chain link by link, over lines too', async () => {
    expect(await sends('export function f(m: Mail) {\n  m.to("a").to("b").send();\n  m\n    .to("a")\n    .draft\n    .send();\n  m.to("a").draft.send().print();\n}'))
      .toEqual(['2 Mail::send', '6 Mail::send', '7 Mail::send']);
    expect(await sends('export function f(m: Mail) {\n  m.to("a").draft.send().print();\n  m.receipts[0].print();\n  m.last?.print();\n}', {}, 'print'))
      .toEqual(['2 Receipt::print', '3 Receipt::print', '4 Receipt::print']);
  });

  it('types a callback\'s parameters by the signature it is passed to', async () => {
    expect(await sends('withMail((mail, other) => {\n  mail.send();\n  other.send();\n});\neach([new Parcel()], (p) => {\n  p.send();\n});\n[new Mail()].forEach((m) => m.send());\nfetchMail().then((m) => m.send());'))
      .toEqual(['2 Mail::send', '3 Parcel::send', '6 Parcel::send', '8 Mail::send', '9 Mail::send']);
  });

  it('takes what a container gives back', async () => {
    expect(await sends('export function f(list: Mail[], set: Set<Parcel>, byId: Record<string, Mail>) {\n  for (const m of list) m.send();\n  for (const p of set) p.send();\n  byId.a.send();\n  box.get("k")?.send();\n  const [first] = list;\n  first.send();\n  list.find(Boolean)!.send();\n}'))
      .toEqual(['2 Mail::send', '3 Parcel::send', '4 Mail::send', '5 Mail::send', '7 Mail::send', '8 Mail::send']);
  });

  it('takes a field\'s declared type, its value, or a constructor parameter property\'s', async () => {
    expect(await sends('export class Office {\n  private readonly a: Mail;\n  #b = new Parcel();\n  constructor(private c: Mail) { this.a = c; }\n  f() {\n    this.a.send();\n    this.#b.send();\n    this.c.send();\n  }\n}\nexport function g(o: Office) {\n  o.c.send();\n}'))
      .toEqual(['6 Mail::send', '7 Parcel::send', '8 Mail::send', '12 Mail::send']);
  });

  it('narrows by instanceof, and reaches every part of a union', async () => {
    expect(await sends('export function f(a: Mail | Parcel) {\n  a.send();\n  if (a instanceof Mail) {\n    a.send();\n  }\n}'))
      .toEqual(['2 Mail::send', '2 Parcel::send', '4 Mail::send']);
  });

  it('takes the class a local is built from over the interface it implements', async () => {
    const { graph } = await index({
      'use.ts': 'interface Router { match(path: string): void }\nclass TrieRouter implements Router {\n  match(path: string): void {}\n}\nexport function f(any: Router) {\n  const router = new TrieRouter();\n  router.match("/");\n  any.match("/");\n}\n',
    });
    expect(calls(graph, 'use.ts', 'match')).toEqual(['7 TrieRouter::match', '8 Router::match']);
  });

  it('lets the innermost binding of a name say what it is', async () => {
    expect(await sends('const m = new Mail();\nexport function f(items: Parcel[]) {\n  m.send();\n  for (const m of items) m.send();\n  { const m = new Parcel(); m.send(); }\n  m.send();\n}'))
      .toEqual(['3 Mail::send', '4 Parcel::send', '5 Parcel::send', '6 Mail::send']);
  });

  it('takes the default export of an expression', async () => {
    expect(await sends('import post from "./post";\npost.send();', { 'post.ts': "import { Mail } from './mail';\nexport default new Mail();\n" }))
      .toEqual(['2 Mail::send']);
  });
});

describe('a TypeScript call through a module or an object', () => {
  it('reads what `typeof import()` says a module holds', async () => {
    expect(await sends([
      "const M = (require('../dist/mail') as typeof import('./mail')).Mail;",
      'new M().send();',
      "const { Parcel: P } = require('./built') as typeof import('./mail');",
      'new P().send();',
      "const D = (require('./x') as typeof import('./box')).default;",
      'D.blank().send();',
      "let held: InstanceType<typeof import('./mail').Parcel>;",
      'held.send();',
    ].join('\n'), { 'box.ts': "import { Mail } from './mail';\nexport default Mail;\n" }))
      .toEqual(['2 Mail::send', '4 Parcel::send', '6 Mail::send', '8 Parcel::send']);
  });

  it('reaches the method of the constant object it names, and that of the object\'s type', async () => {
    const { graph } = await index({
      'router.ts': 'export interface Router { match(path: string): void; add?(): void }\nexport const plain: Router = {\n  match(path) {},\n};\nexport const other: Router = {\n  match(path) {},\n};\n',
      'use.ts': "import { plain } from './router';\nplain.match('/');\n",
    });
    expect(calls(graph, 'use.ts', 'match')).toEqual(['2 Router::match', '2 plain::match']);
  });
});

describe('a TypeScript call on what is none of the project\'s', () => {
  it('reaches no project method, if it is the only one of that name', async () => {
    const { graph } = await index({
      'cache.ts': 'export class Cache {\n  has(k: string) { return true; }\n  append(k: string) {}\n  setHeader(k: string) {}\n  json() {}\n  trim() {}\n}\n',
      'use.ts': `import { createServer } from 'http';
import type { Client } from 'some-client';
export function f(ids: Set<string>, form: FormData, client: Client, text: string) {
  ids.has('a');
  form.append('a', 'b');
  client.json();
  text.trim();
  createServer((request, response) => {
    response.setHeader('a', 'b');
  });
  fetch('/').then((r) => r.json());
  new Map<string, number>().has('a');
}
`,
    });
    for (const name of ['has', 'append', 'json', 'trim', 'setHeader']) expect(calls(graph, 'use.ts', name)).toEqual([]);
  });

  it('is the global type, not a class of that name that the file doesn\'t import', async () => {
    const { graph } = await index({
      'request.ts': 'export class Request {\n  json() {}\n}\n',
      'use.ts': 'export function f(r: Request) {\n  r.json();\n}\n',
      'own.ts': "import { Request } from './request';\nexport function f(r: Request) {\n  r.json();\n}\n",
    });
    expect(calls(graph, 'use.ts', 'json')).toEqual([]);
    expect(calls(graph, 'own.ts', 'json')).toEqual(['3 Request::json']);
  });
});

describe('JavaScript', () => {
  it('reads JSDoc, CommonJS and what functions return', async () => {
    const { graph } = await index({
      'mail.js': 'class Mail {\n  send() { return this; }\n}\nclass Parcel {\n  send() {}\n}\nfunction make() { return new Mail(); }\nmodule.exports = { Mail, Parcel, make };\n',
      'use.js': `const { Parcel, make } = require('./mail');
/** @param {import('./mail').Mail} a @param {Parcel} b */
function f(a, b) {
  a.send();
  b.send();
  make().send().send();
}
/** @type {Parcel} */
const p = lookup();
p.send();
`,
    });
    expect(calls(graph, 'use.js', 'send')).toEqual(['4 Mail::send', '5 Parcel::send', '6 Mail::send', '6 Mail::send', '10 Parcel::send']);
  });

  it('reads a route handler\'s calls where they stand', async () => {
    const { graph } = await index({
      'package.json': '{"dependencies":{"express":"4"}}',
      'users.js': 'class Users {\n  list() {}\n}\nmodule.exports = { Users };\n',
      'app.js': `const express = require('express');
const { Users } = require('./users');
const app = express();
const users = new Users();
app.get('/users', (req, res) => {
  const all = users.list();
  res.json(all);
});
`,
    });
    const route = graph.getNodesByKind('route')[0]!;
    const list = graph.getOutgoingEdges(route.id).filter((e) => e.kind === 'calls');
    expect(list.map((e) => `${e.line} ${graph.getNode(e.target)!.qualifiedName}`)).toEqual(['6 Users::list']);
  });
});

describe('awkward source', () => {
  it('is read past without losing the calls after it', async () => {
    expect(await sends([
      'const re = /[/"`]{2}/g, half = 4 / 2 / 1;',
      'const text = `a ${makeMail().send()} ${`b ${1}`} }`;',
      'const less = (a: number, b: number) => a < b && b > a;',
      'function generic<T extends { a: string }>(x: T): x is T & { b: 1 } { return true; }',
      'label: for (;;) { break label; }',
      'const o = { async *gen() {}, get send() { return 1; }, ["x" + 1]: 2, if: 3 } satisfies object;',
      'abstract class A { declare x: number; abstract y(): void; static { makeMail().send(); } }',
      'enum E { A = 1, B = A << 2 }',
      'const cast = <T,>(v: unknown): T => v as T;',
      'cast<Mail>(1).send();',
      'makeMail()',
      '// a comment before the dot',
      '  .send();',
    ].join('\n'))).toEqual(['2 Mail::send', '7 Mail::send', '10 Mail::send', '13 Mail::send']);
  });

  it('that breaks off in the middle costs nothing but itself', async () => {
    for (const broken of ['const s = `${', 'class X {', 'f(((', 'const x = {a: [1, {', 'type T = { a: (', 'x ? y :', '/* open', "const r = /abc", '<div>{']) {
      const { graph } = await index({ 'mail.ts': MAIL, 'broken.tsx': broken, 'use.ts': "import { Mail } from './mail';\nnew Mail().send();\n" });
      expect(calls(graph, 'use.ts', 'send')).toEqual(['2 Mail::send']);
    }
  });
});

/** The confidence of the one call of `method` in `file`. */
function confidence(graph: CodeGraph, file: string, method: string): number {
  const edges = graph.getNodesInFile(file).flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls' && graph.getNode(e.target)!.name === method);
  expect(edges).toHaveLength(1);
  return edges[0]!.metadata!.confidence as number;
}

describe('a method of a type declared in more than one place', () => {
  const SHAPE = 'export interface Shape extends Extras.Shape {}\nexport class Shape { area() { return 1; } }\nexport class Square extends Shape {}\n';
  const USE = "import { Shape, Square } from './shape';\nexport function use(shape: Shape, square: Square) {\n  shape.area();\n  shape.spin();\n  square.spin();\n  shape.grow();\n}\n";
  const SPIN = 'export interface Spinning { spin(): void }\ndeclare global {\n  namespace Extras {\n    interface Shape extends Spinning {}\n  }\n}\n';
  const GROW = 'declare global {\n  namespace Extras {\n    interface Shape { grow(): void }\n  }\n}\nexport {};\n';
  const OTHER = 'export class Top { spin() {} }\nexport class Plant { grow() {} }\n';

  it('is the one of a global namespace an interface beside the class extends, in any file', async () => {
    const { graph } = await index({ 'shape.ts': SHAPE, 'spin.ts': SPIN, 'grow.d.ts': GROW, 'other.ts': OTHER, 'use.ts': USE });
    expect(calls(graph, 'use.ts', 'area')).toEqual(['3 Shape::area']);
    expect(calls(graph, 'use.ts', 'spin')).toEqual(['4 Spinning::spin', '5 Spinning::spin']);
    expect(calls(graph, 'use.ts', 'grow')).toEqual(['6 Shape::grow']);
    expect(confidence(graph, 'use.ts', 'grow')).toBeGreaterThanOrEqual(0.8);
  });

  it('is found where class, interface and namespace are all in one file', async () => {
    const { graph } = await index({
      'all.ts': 'export interface Spinning { spin(): void }\ndeclare global { namespace Extras { interface Shape extends Spinning {} } }\n' + SHAPE + 'export function use(s: Shape) { s.spin(); }\n',
      'other.ts': OTHER,
    });
    expect(calls(graph, 'all.ts', 'spin')).toEqual(['6 Spinning::spin']);
  });

  it('is the one another file adds to the module of the class', async () => {
    const { graph } = await index({
      'shape.ts': 'export class Shape { area() { return 1; } }\n',
      'plugin.ts': "import { Shape } from './shape';\ndeclare module './shape' {\n  interface Shape { spin(): void }\n}\nShape.prototype.spin = function () {};\n",
      'unrelated.ts': "declare module './elsewhere' {\n  interface Shape { grow(): void }\n}\nexport {};\n",
      'other.ts': 'export class Top { spin() {} }\n',
      'use.ts': "import { Shape } from './shape';\nnew Shape().spin();\nnew Shape().grow();\n",
    });
    expect(calls(graph, 'use.ts', 'spin')).toEqual(['2 Shape::spin']);
    expect(calls(graph, 'use.ts', 'grow')).toEqual([]);
  });

  it('is none where no declaration has it', async () => {
    const { graph } = await index({ 'shape.ts': SHAPE, 'spin.ts': SPIN, 'other.ts': 'export class Plant { grow() {} }\n', 'use.ts': USE });
    expect(calls(graph, 'use.ts', 'spin')).toHaveLength(2);
    expect(calls(graph, 'use.ts', 'grow')).toEqual([]);
  });

  it('is read again by a sync when one of them changes', async () => {
    const files = { 'shape.ts': SHAPE, 'spin.ts': SPIN, 'grow.d.ts': GROW, 'other.ts': OTHER, 'use.ts': USE };
    const { graph, root } = await index(files);
    write(root, { 'grow.d.ts': GROW.replace('grow(): void', 'shrink(): void') });
    await graph.sync();
    expect(calls(graph, 'use.ts', 'grow')).toEqual([]);
    write(root, { 'grow.d.ts': GROW });
    await graph.sync();
    expect(calls(graph, 'use.ts', 'grow')).toEqual(['6 Shape::grow']);
  });
});

describe('an object literal', () => {
  it('has the methods of what it spreads, the last of a name counting', async () => {
    const { graph } = await index({
      'mail.ts': MAIL,
      'box.ts': [
        "import { Mail, Parcel } from './mail';",
        'interface Api { add(name: string): void }',
        'class Store { add(name: string) {} }',
        'function api(): Api { return new Store(); }',
        'export function box() { return { ...api(), close() {} }; }',
        'export function both(mail: Mail, parcel: Parcel) { return { ...mail, ...parcel }; }',
        'export function own(parcel: Parcel) { return { ...parcel, ...api() }; }',
      ].join('\n'),
      'use.ts': "import { box, both, own } from './box';\nconst b = box();\nb.add('a');\nboth(null!, null!).send();\nown(null!).print();\n",
    });
    expect(calls(graph, 'use.ts', 'add')).toEqual(['3 Api::add']);
    expect(calls(graph, 'use.ts', 'send')).toEqual(['4 Parcel::send']);
    expect(calls(graph, 'use.ts', 'print')).toEqual(['5 Parcel::print']);
  });

  it('has the function a shorthand entry names', async () => {
    const { graph } = await index({
      'kit.ts': 'export function kit() {\n  function build() {}\n  function pack() {}\n  const tools = { build, pack };\n  return tools;\n}\n',
      'other.ts': 'export class House { build() {} }\n',
      'use.ts': "import { kit } from './kit';\nkit().build();\nusing held = kit();\nheld.build();\n",
    });
    expect(graph.getNodesInFile('use.ts').flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!).filter((n) => n.name === 'build').map((n) => n.filePath)).toEqual(['kit.ts', 'kit.ts']);
  });
});

describe('a type that is not all read', () => {
  const OTHER = 'export class Engine { start() {} }\n';
  const guessed = async (files: Record<string, string>): Promise<string[]> => {
    const { graph } = await index({ 'other.ts': OTHER, ...files });
    const made = calls(graph, 'use.ts', 'start');
    if (made.length > 0) expect(confidence(graph, 'use.ts', 'start')).toBeLessThan(0.8);
    return made;
  };

  it.each([
    ['extends a class that is not found', "import { Base } from './generated/base';\nclass Car extends Base { stop() {} }\nexport function use(c: Car) { c.start(); }\n", ['3 Engine::start']],
    ['extends what a function makes', 'declare function mixed(x: unknown): any;\nclass Car extends mixed(Object) { stop() {} }\nexport function use(c: Car) { c.start(); }\n', ['3 Engine::start']],
    ['is spread from an import that is not found', "import { parts } from './generated/parts';\nexport function use() {\n  const c = { ...parts, stop() {} };\n  c.start();\n}\n", ['4 Engine::start']],
    ['is an import that is not found', "import { car } from './generated/car';\nexport function use() { car.start(); }\n", ['2 Engine::start']],
    ['is all read', 'class Car { stop() {} }\nexport function use(c: Car) { (c as Car).stop(); c.start(); }\n', []],
    ['extends a package\'s class', "import { Base } from 'base-kit';\nclass Car extends Base { stop() {} }\nexport function use(c: Car) { c.start(); }\n", ['3 Engine::start']],
    ['is either of two that are a library\'s', 'export function use(c: Set<string> | Map<string, string>) { c.start(); }\n', []],
    ['is a library\'s or may have it from a package', "import { Base } from 'base-kit';\nclass Car extends Base { stop() {} }\nexport function use(c: Car | Set<string>) { c.start(); }\n", ['3 Engine::start']],
    ['is `this`, of a class that extends a package\'s', "import { Base } from 'base-kit';\nexport class Car extends Base { go() { this.start(); } }\n", ['2 Engine::start']],
    ['is no type at all', 'export function use(c: any) { c.start(); }\n', ['1 Engine::start']],
    ['is a type parameter\'s, and may have more than that extends', 'class Car { stop() {} }\nexport function use<T extends Car>(make: () => T) { const c = make(); c.start(); }\n', ['2 Engine::start']],
  ])('gives a call of the one method of the name when it %s', async (_when, code, expected) => {
    expect(await guessed({ 'package.json': '{"name":"cars","dependencies":{"base-kit":"1"}}', 'use.ts': code })).toEqual(expected);
  });

  it('may be given methods anywhere, where it is JavaScript\'s, or elsewhere, where it is a declaration file\'s', async () => {
    const js = await index({ 'other.js': 'export class Engine { start() {} }\n', 'use.js': 'class Car { stop() {} }\nexport function use() { const c = new Car(); c.start(); }\n' });
    expect(sure(js.graph, 'use.js')).toEqual(['2 Engine::start 0.7']);
    const declared = await index({ 'other.ts': OTHER, 'car.d.ts': 'export declare class Car { stop(): void; }\n', 'use.ts': "import { Car } from './car';\nexport function use(c: Car) { c.start(); }\n" });
    expect(sure(declared.graph, 'use.ts')).toEqual(['2 Engine::start 0.7']);
  });

  it('takes nothing from what the value is sure to be, if it may be one that is all read too', async () => {
    const { graph } = await index({
      'package.json': '{"name":"cars","dependencies":{"base-kit":"1"}}', 'other.ts': OTHER,
      'use.ts': "import { Base } from 'base-kit';\nimport { Engine } from './other';\nclass Car extends Base { stop() {} }\nexport function use(c: Car | Engine) { c.start(); }\n",
    });
    expect(sure(graph, 'use.ts')).toEqual(['4 Engine::start 0.9']);
  });

  it('is read again by a sync when a file it was read from changes', async () => {
    const car = "import { Base } from './generated/base';\nexport class Car extends Base { stop() {} }\n";
    const { graph, root } = await index({ 'other.ts': OTHER, 'car.ts': car, 'use.ts': "import { Car } from './car';\nexport function use(c: Car) { c.start(); }\n" });
    expect(calls(graph, 'use.ts', 'start')).toEqual(['2 Engine::start']);
    write(root, { 'car.ts': 'export class Car { stop() {} }\n' });
    await graph.sync();
    expect(calls(graph, 'use.ts', 'start')).toEqual([]);
  });
});

describe('a value', () => {
  it('that is a function has its own `call` and `bind`, not a project\'s', async () => {
    const { graph } = await index({
      'phone.ts': 'export class Phone { call() {}\n  bind() {} }\n',
      'use.ts': 'function run() {}\nexport function use() { run.call(null); run.bind(null); }\n',
    });
    expect(sure(graph, 'use.ts')).toEqual([]);
  });

  it('of a field that holds a function is called through the field', async () => {
    const { graph } = await index({
      'text.ts': 'const make = () => (s: string) => [s];\nexport class Text {\n  static split = make();\n  run() { return Text.split("a"); }\n}\nexport class Cake { split() {} }\n',
    });
    expect(calls(graph, 'text.ts', 'split')).toEqual(['4 Text::split']);
  });

  it('of any kind a map of them has is each', async () => {
    const { graph } = await index({
      'node.ts': 'abstract class Base { abstract print(): string }\nclass A extends Base { print() { return "a"; } }\nclass B extends Base { print() { return "b"; } }\ninterface Kinds { a: A; b: B }\ntype Any = Kinds[keyof Kinds];\nexport function all(list: Any[]) { return list.map((n) => n.print()); }\nexport function some(list?: Any[]) { return (list || []).filter((n) => n.print()); }\nclass C { print() {} }\n',
    });
    expect(calls(graph, 'node.ts', 'print')).toEqual(['6 A::print', '6 B::print', '7 A::print', '7 B::print']);
  });
});

describe('a value in brackets', () => {
  it('is of the type it is cast to, or of what is awaited in it', async () => {
    const { graph } = await index({
      'svc.ts': 'export class Svc { handle(): void {} }\nexport class Other { handle(): void {} }\nexport async function load(): Promise<Svc> { return new Svc(); }\n',
      'use.ts': `import { Svc, Other, load } from './svc';
export async function run(y: unknown, z?: Svc) {
  (y as Svc).handle();
  (<Svc>y).handle();
  ((y as unknown) as Other).handle();
  (z!).handle();
  (await load()).handle();
  (y as string).handle();
}
`,
    });
    expect(sure(graph, 'use.ts')).toEqual(['3 Svc::handle 0.9', '4 Svc::handle 0.9', '5 Other::handle 0.9', '6 Svc::handle 0.9', '7 Svc::handle 0.9']);
  });
});

describe('what a library\'s type holds', () => {
  const USERS = 'export class User { greet() {} }\nexport class Other { greet() {} }\n';
  const use = async (body: string) => sure((await index({ 'package.json': '{"name":"app","dependencies":{"away":"1"}}', 'users.ts': USERS, 'use.ts': `import { User, Other } from './users';\n${body}` })).graph, 'use.ts');

  it('is known of an AsyncLocalStorage, and of no other', async () => {
    expect(await use("import { AsyncLocalStorage } from 'node:async_hooks';\nconst now = new AsyncLocalStorage<User>();\nexport function go() { now.getStore()!.greet(); }\n")).toEqual(['4 User::greet 0.9']);
    expect(await use("import { Box } from 'away';\nexport function go(b: Box<string>) { b.open().greet(); }\n")).toEqual([]);
  });

  it('may be the project\'s: a call on what it gives keeps its guess', async () => {
    const { graph } = await index({
      'package.json': '{"name":"app","dependencies":{"away":"1"}}',
      'users.ts': 'export class User { greet() {} }\n',
      'use.ts': "import { Repository } from 'away';\nimport { User } from './users';\nexport async function go(all: Repository<User>) {\n  const u = await all.findOne();\n  u.greet();\n}\n",
    });
    expect(calls(graph, 'use.ts', 'greet')).toEqual(['5 User::greet']);
    expect(confidence(graph, 'use.ts', 'greet')).toBeLessThan(0.8);
  });
});

describe('a value of several types', () => {
  const SHAPES = ['Round', 'Square', 'Flat', 'Tall', 'Wide'].map((name) => `export class ${name} { kind = '${name}'; round?: boolean; roll(): void {} get roller() { return () => {}; } }`).join('\n');
  const use = (body: string, type = 'Round | Square') => index({ 'shapes.ts': SHAPES, 'use.ts': `import { Round, Square, Flat, Tall, Wide } from './shapes';\nimport type { Away } from 'away';\nexport function run(shape: ${type}, kind?: string) {\n${body}\n}\n` });

  it('reaches each of up to four, and of more the first, which it can be too', async () => {
    expect(sure((await use('  shape.roll();', 'Round | Square | Flat | Tall')).graph, 'use.ts')).toEqual(['4 Round::roll 0.9', '4 Square::roll 0.9', '4 Flat::roll 0.9', '4 Tall::roll 0.9']);
    expect(sure((await use('  shape.roll();', 'Round | Square | Flat | Tall | Wide')).graph, 'use.ts')).toEqual(['4 Round::roll 0.9']);
  });

  it('reaches the one that is known, if another is a library\'s', async () => {
    expect(sure((await use('  shape.roll();', 'Round | Away | null')).graph, 'use.ts')).toEqual(['4 Round::roll 0.9']);
  });

  it('is called through a getter, which gives what is called', async () => {
    expect(sure((await use('  shape.roller(); [shape][0].roller();', 'Round')).graph, 'use.ts')).toEqual(['4 Round::roller 0.9', '4 Round::roller 0.9']);
  });

  it('is a guess where a test that isn\'t read says which it is', async () => {
    for (const body of [
      '  if (shape.kind === "Round") shape.roll();',
      '  if (kind) { if (shape.kind === "Round") { kind; shape.roll(); } }',
      '  if (shape.kind === "Flat") { kind; } else { shape.roll(); }',
      '  if (shape.kind === "Flat") { kind; } else if (kind) { shape.roll(); }',
      '  if (shape.kind !== "Round") return; shape.roll();',
      '  if (shape.kind !== "Round") { kind; return; } [1].forEach(() => { kind; }); shape.roll();',
      '  switch (shape.kind) { case "Round": shape.roll(); }',
      '  return shape.kind === "Round" && shape.roll();',
      '  return shape.kind === "Round" ? shape.roll() : null;',
      '  return isRound(shape) ? shape.roll() : null;',
      '  if ("round" in shape) shape.roll();',
      '  while (shape.kind === kind) shape.roll();',
    ]) {
      expect(sure((await use(body)).graph, 'use.ts'), body).toEqual(['4 Round::roll 0.7', '4 Square::roll 0.7']);
    }
  }, 30_000);

  it('is sure where no test is of its type', async () => {
    for (const body of [
      '  if (shape) shape.roll();',
      '  if (shape !== null && kind) { shape.roll(); }',
      '  if (shape == undefined) return; shape.roll();',
      '  if (!shape) return; shape.roll();',
      '  return shape && shape.roll();',
      '  return kind === "Round" && shape.roll();',
      '  if (kind === "Round") shape.roll();',
      '  if (shape.kind === "Round") { kind; } shape.roll();',
      '  const other = shape.kind; if (other) shape.roll();',
      '  const was = shape.kind === "Round" ? 1 : 2; shape.roll();',
    ]) {
      expect(sure((await use(body)).graph, 'use.ts'), body).toEqual(['4 Round::roll 0.9', '4 Square::roll 0.9']);
    }
  }, 30_000);

  it('is the one that `instanceof` says', async () => {
    expect(sure((await use('  if (shape instanceof Square) shape.roll();')).graph, 'use.ts')).toEqual(['4 Square::roll 0.9']);
  });

  it('is a guess for a field that is tested, and not for another', async () => {
    const { graph } = await index({
      'shapes.ts': SHAPES,
      'use.ts': `import { Round, Square } from './shapes';
export class Box {
  shape!: Round | Square;
  other!: Round | Square;
  run() {
    if (this.shape.kind === 'Round') this.shape.roll();
    if (this.other.kind === 'Round') this.shape.roll();
  }
}
`,
    });
    expect(sure(graph, 'use.ts')).toEqual(['6 Round::roll 0.7', '6 Square::roll 0.7', '7 Round::roll 0.9', '7 Square::roll 0.9']);
  });
});

describe('a sync', () => {
  it('knows of a call along a chain the files the whole chain was read from', async () => {
    const { graph } = await index({
      'a.ts': "import { B } from './b';\nexport class A { b() { return new B(); } }\n",
      'b.ts': 'export class B { b() {}\n  c(): B { return this; } }\n',
      'use.ts': "import { A } from './a';\nconst a = new A();\na.b().c();\na.b().c().c();\n",
    });
    const edges = graph.getNodesInFile('use.ts').flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls' && graph.getNode(e.target)?.name === 'c');
    expect(edges.length).toBeGreaterThanOrEqual(2);
    for (const edge of edges) expect(edge.metadata?.typeFrom).toEqual(['a.ts', 'b.ts']);
  });

  it('reads a call again when a file its type came from changes', async () => {
    const { graph, root } = await index({
      'mail.ts': MAIL,
      'post.ts': "import { makeMail } from './mail';\nexport function current() { return makeMail(); }\n",
      'use.ts': "import { current } from './post';\ncurrent().send();\n",
    });
    expect(calls(graph, 'use.ts', 'send')).toEqual(['2 Mail::send']);
    write(root, { 'post.ts': "import { Parcel } from './mail';\nexport function current() { return new Parcel(); }\n" });
    await graph.sync();
    expect(calls(graph, 'use.ts', 'send')).toEqual(['2 Parcel::send']);
    write(root, { 'post.ts': "export function current() { return new Set(); }\n" });
    await graph.sync();
    expect(calls(graph, 'use.ts', 'send')).toEqual([]);
  });
});
