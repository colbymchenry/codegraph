/**
 * A TS/JS value that is only named like a class (`ky` beside `class Ky`) is at
 * best an instance of it, and an instance never reaches a static method: the
 * guesses made from a receiver's name give no static member (#3429). The class
 * itself, written by its own name, still does.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let tempDir: string;
let cg: CodeGraph | null = null;

async function index(files: Record<string, string>): Promise<void> {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-static-instance-recv-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  cg = await CodeGraph.init(tempDir, { index: true });
}

/** The methods the function with this name calls, as `qualifiedName (file:line)`. */
function methodsCalledBy(name: string): string[] {
  const from = cg!.getNodesByKind('function').find((n) => n.name === name);
  expect(from, `${name} should be indexed`).toBeDefined();
  return cg!.getOutgoingEdges(from!.id).filter((e) => e.kind === 'calls')
    .map((e) => cg!.getNode(e.target)!)
    .filter((t) => t.kind === 'method')
    .map((t) => `${t.qualifiedName} (${t.filePath}:${t.startLine})`)
    .sort();
}

afterEach(() => {
  cg?.close();
  cg = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

/** The issue's project: `ky` is the default export, typed `KyInstance`; `Ky.create` is static. */
const KY_PACKAGE = JSON.stringify({ name: 'ky', type: 'module', exports: './src/index.ts' }, null, '\t') + '\n';
const KY_CORE = 'export class Ky {\n\tstatic create(input: string): string {\n\t\treturn input;\n\t}\n}\n';
const KY_INDEX =
  'export type KyInstance = {\n\tcreate: (defaults?: object) => KyInstance;\n};\n\n' +
  'declare function createInstance(): KyInstance;\n\nconst ky = createInstance();\nexport default ky;\n';
const kyUse = (receiver: string): string =>
  `import ${receiver} from 'ky';\n\n` +
  `export function selfImport() {\n\treturn ${receiver}.create({});\n}\n\n` +
  `export async function dynamicImport() {\n\tconst {default: ${receiver}} = await import('./index.js');\n\treturn ${receiver}.create({});\n}\n`;

describe('a value named like a class, and that class\'s static method (#3429)', () => {
  it('does not link the call to the static method', async () => {
    await index({ 'package.json': KY_PACKAGE, 'src/core.ts': KY_CORE, 'src/index.ts': KY_INDEX, 'src/use.ts': kyUse('ky') });
    for (const fn of ['selfImport', 'dynamicImport']) {
      expect(methodsCalledBy(fn), fn).not.toContain('Ky::create (src/core.ts:2)');
    }
  });

  it('links the instance type\'s member alone for a receiver with another name', async () => {
    await index({ 'package.json': KY_PACKAGE, 'src/core.ts': KY_CORE, 'src/index.ts': KY_INDEX, 'src/use.ts': kyUse('client') });
    expect(methodsCalledBy('selfImport')).toEqual([]);
    expect(methodsCalledBy('dynamicImport')).toEqual(['KyInstance::create (src/index.ts:2)']);
  });

  it('still finds the instance type\'s member of a value named like it', async () => {
    await index({ 'package.json': KY_PACKAGE, 'src/index.ts': KY_INDEX, 'src/use.ts': kyUse('kyInstance') });
    for (const fn of ['selfImport', 'dynamicImport']) expect(methodsCalledBy(fn), fn).toEqual(['KyInstance::create (src/index.ts:2)']);
  });

  it('still finds it when the class has another name', async () => {
    await index({
      'package.json': KY_PACKAGE,
      'src/core.ts': KY_CORE.replace('class Ky', 'class Engine'),
      'src/index.ts': KY_INDEX,
      'src/use.ts': kyUse('kyInstance'),
    });
    for (const fn of ['selfImport', 'dynamicImport']) expect(methodsCalledBy(fn), fn).toEqual(['KyInstance::create (src/index.ts:2)']);
  });
});

describe('what an instance does reach', () => {
  it('takes the instance method of the name over the static one beside it', async () => {
    await index({
      'both.ts':
        'export class Ky {\n\tstatic create(input: string): string {\n\t\treturn input;\n\t}\n' +
        '\tcreate(n: number): number {\n\t\treturn n;\n\t}\n}\n' +
        'export class Other {\n\tcreate(): void {}\n}\n',
      'use.ts':
        "import {Ky} from './both';\n" +
        "export function onClass() {\n\treturn Ky.create('x');\n}\n" +
        'export function onValue(ky: any) {\n\treturn ky.create(1);\n}\n',
    });
    expect(methodsCalledBy('onClass')).toEqual(['Ky::create (both.ts:2)']);
    expect(methodsCalledBy('onValue')).toEqual(['Ky::create (both.ts:5)']);
  });

  it('takes the method a base class declares, past a static of the name', async () => {
    await index({
      'base.ts':
        'export class Base {\n\tsave(): void {}\n\tstatic load(): void {}\n}\n' +
        'export class Model extends Base {\n\tstatic save(): void {}\n}\n' +
        'export class Elsewhere {\n\tsave(): void {}\n\tload(): void {}\n}\n',
      'use.ts':
        "import {Model} from './base';\n" +
        'export function onValue(model: any) {\n\tmodel.save();\n}\n' +
        'export function onlyStatic(model: any) {\n\tmodel.load();\n}\n' +
        'export function onClass() {\n\tModel.save();\n}\n',
    });
    expect(methodsCalledBy('onValue')).toEqual(['Base::save (base.ts:2)']);
    expect(methodsCalledBy('onlyStatic')).toEqual([]);
    expect(methodsCalledBy('onClass')).toEqual(['Model::save (base.ts:6)']);
  });

  it('is not handed another class\'s method once the static one is ruled out', async () => {
    await index({
      'services.ts':
        'export class UserService {\n\tstatic build(): UserService {\n\t\treturn new UserService();\n\t}\n}\n' +
        'export class OrderService {\n\tbuild(): void {}\n}\n',
      'use.ts': 'export function run(userService: any) {\n\treturn userService.build();\n}\n',
    });
    expect(methodsCalledBy('run')).toEqual([]);
  });

  it('still reaches a member assigned on a function, through that function\'s own name', async () => {
    await index({
      'factory.js':
        'export function createInstance() {\n\tfunction ky(input) {\n\t\treturn input;\n\t}\n' +
        '\tky.extend = function (defaults) {\n\t\treturn ky;\n\t};\n\tky.extend({});\n\treturn ky;\n}\n' +
        'export class Unrelated {\n\textend() {}\n}\n',
    });
    expect(methodsCalledBy('createInstance')).toEqual(['createInstance::ky::extend (factory.js:5)']);
  });
});
