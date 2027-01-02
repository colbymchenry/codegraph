/**
 * Follow-ups to #3429's fix (js-instance-receiver-static-methods.test.ts), from
 * the review of #3438, which first tried to fix #3429 by dropping static
 * candidates whenever the receiver's name started lower case. That filter had
 * two side effects, pinned here so they stay gone: a dropped static left one
 * unrelated instance method to win as the only one of its name, and a
 * lower-case value that holds the class itself lost its static call. Two more
 * shapes from that review still differed on main and are fixed: `_ky` is a
 * value as `ky` is, and a sync that makes a method `static`, or stops it
 * being one, agrees with a fresh index.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let tempDir: string;
let cg: CodeGraph | null = null;

async function index(files: Record<string, string>): Promise<void> {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-static-followup-'));
  for (const [rel, content] of Object.entries(files)) write(rel, content);
  cg = await CodeGraph.init(tempDir, { index: true });
}

function write(rel: string, content: string): void {
  const abs = path.join(tempDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

/** The methods the function with this name calls, by qualified name. */
function methodsCalledBy(name: string): string[] {
  const from = cg!.getNodesByKind('function').find((n) => n.name === name);
  expect(from, `${name} should be indexed`).toBeDefined();
  return cg!.getOutgoingEdges(from!.id).filter((e) => e.kind === 'calls')
    .map((e) => cg!.getNode(e.target)!)
    .filter((t) => t.kind === 'method')
    .map((t) => t.qualifiedName)
    .sort();
}

afterEach(() => {
  cg?.close();
  cg = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('a static method ruled out for a value (#3438)', () => {
  it('does not leave the one other method of the name to take the call', async () => {
    // codegraph's own `matcher.snapshot()` on a structural type went to an
    // unrelated `snapshot` once a static namesake was dropped.
    await index({
      'src/a.ts':
        'export class Clock { static snapshot(): number { return 1; } }\n' +
        'export class Store { snapshot(): string[] { return []; } }\n',
      'src/use.ts':
        'export function f(matcher: { snapshot?: () => number }) {\n' +
        '  return matcher.snapshot ? matcher.snapshot() : 0;\n}\n',
    });
    expect(methodsCalledBy('f')).toEqual([]);
  });

  it('keeps the static call of a lower-case value that holds the class', async () => {
    await index({
      'src/core.ts':
        'export class Registry { static register(n: string): void {} }\n' +
        'export class Plug { static install(a: unknown): void {} }\n',
      'src/use.ts':
        "import { Registry, Plug } from './core';\n" +
        "export function a() { const registry = Registry; registry.register('x'); }\n" +
        'export function b(plug: typeof Plug) { plug.install(1); }\n' +
        'export function c() { for (const plug of [Plug]) plug.install(1); }\n',
    });
    expect(methodsCalledBy('a')).toEqual(['Registry::register']);
    expect(methodsCalledBy('b')).toEqual(['Plug::install']);
    expect(methodsCalledBy('c')).toEqual(['Plug::install']);
  });
});

/** #3429's shape: a static `Ky.create` beside the instance type's `create`. */
const KY_CORE = 'export class Ky { static create(x?: string) { return x; } }\n';
const KY_INSTANCE = 'export class KyInstance { create(x?: object) { return this; } }\n';

describe('a value named like a class behind a `_` (#3438)', () => {
  it('reaches no static method, as the same name without the `_` does', async () => {
    await index({
      'src/core.ts': KY_CORE,
      'src/instance.ts': KY_INSTANCE,
      'src/use.ts':
        'export function plain(ky: any) { return ky.create(); }\n' +
        'export function one(_ky: any) { return _ky.create(); }\n' +
        'export function two(__ky: any) { return __ky.create(); }\n',
    });
    expect(methodsCalledBy('plain')).toEqual([]);
    expect(methodsCalledBy('one')).toEqual([]);
    expect(methodsCalledBy('two')).toEqual([]);
  });

  it('still lets a capitalised name behind a `_` call the static method', async () => {
    await index({
      'src/core.ts': KY_CORE,
      'src/instance.ts': KY_INSTANCE,
      'src/use.ts': "import { Ky as _Ky } from './core';\nexport function run() { return _Ky.create(); }\n",
    });
    expect(methodsCalledBy('run')).toEqual(['Ky::create']);
  });
});

describe('a method that becomes static, or stops being static, in a sync (#3438)', () => {
  const use = "export function run(ky: any) { return ky.create('x'); }\n";

  it('drops the call an instance no longer reaches, as a fresh index does', async () => {
    await index({ 'src/core.ts': KY_CORE.replace('static ', ''), 'src/instance.ts': KY_INSTANCE, 'src/use.ts': use });
    expect(methodsCalledBy('run')).toEqual(['Ky::create']);
    write('src/core.ts', KY_CORE);
    await cg!.sync();
    expect(methodsCalledBy('run')).toEqual([]);
  });

  it('links the call an instance now reaches, as a fresh index does', async () => {
    await index({ 'src/core.ts': KY_CORE, 'src/instance.ts': KY_INSTANCE, 'src/use.ts': use });
    expect(methodsCalledBy('run')).toEqual([]);
    write('src/core.ts', KY_CORE.replace('static ', ''));
    await cg!.sync();
    expect(methodsCalledBy('run')).toEqual(['Ky::create']);
  });

  it('re-reads the calls when two classes of one file trade `static`', async () => {
    const two = (staticOn: 'A' | 'B') =>
      `export class A { ${staticOn === 'A' ? 'static ' : ''}create() {} }\n` +
      `export class B { ${staticOn === 'B' ? 'static ' : ''}create() {} }\n`;
    await index({ 'src/core.ts': two('A'), 'src/use.ts': 'export function run(b: any) { return b.create(); }\n' });
    expect(methodsCalledBy('run')).toEqual(['B::create']);
    write('src/core.ts', two('B'));
    await cg!.sync();
    expect(methodsCalledBy('run')).toEqual([]);
  });
});
