import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-3612-'));
  const files: Record<string, string> = {
    'src/types.ts': `export type Client = { get: (url: string) => number; send: (url: string) => number; };`,
    'src/other.ts': `export class Other { get(url: string): number { return 2; } send(url: string): number { return 3; } }
export type Client = { get: (url: string) => number; send: (url: string) => number; };`,
    'src/factory.ts': `import type { Client } from './types';
export function make(): Client { return {} as Client; }`,
    'src/named.ts': `import { make } from './factory';
export const namedClient = make();`,
    'src/negative.ts': `import type { Client } from './types';
import type { Other } from './other';
const create = (): Client => ({}) as Client;
let mutable = (): Client => ({}) as Client;
mutable = (): Other => ({}) as Other;
export function shadow(create: () => Other) { const value = create(); return value.get('a'); }
export function changed() { const value = mutable(); return value.get('a'); }
const generic = <T>(v: T): T => v;
export function genericUse(other: Other) { const value = generic(other); return value.get('a'); }
const union = (): Client | Other => ({}) as Client;
export function uncertain() { const value = union(); return value.get('a'); }`,
    'src/client.ts': `import type {Client} from './types';
const makeClient = (): Client => ({}) as Client;
const client = makeClient();
export function sameFileSend() { return client.send('a'); }
export function sameFileGet() { return client.get('a'); }
export default client;`,
    'src/use.ts': `import client from './client';
import { namedClient as aliased } from './named';
export function namedGet() { return aliased.get('b'); }
export function importedSend() { return client.send('b'); }
export function importedGet() { return client.get('b'); }`,
  };
  for (const [rel, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), source);
  }
  cg = await CodeGraph.init(root, { index: true });
});
afterAll(() => { cg?.close(); if (root) fs.rmSync(root, { recursive: true, force: true }); });
function calls(file: string, name: string): string[] {
  const n = cg.getNodesInFile(file).find((node) => node.name === name && node.kind === 'function');
  if (!n) throw new Error(`Missing ${name}`);
  return cg.getOutgoingEdges(n.id).filter((e) => e.kind === 'calls').map((e) => {
    const t = cg.getNode(e.target);
    return `${t?.name}@${t?.filePath}`;
  });
}
describe('types of constants from annotated factories #3612', () => {
  for (const [file, name, method] of [
    ['src/client.ts', 'sameFileSend', 'send'],
    ['src/client.ts', 'sameFileGet', 'get'],
    ['src/use.ts', 'importedSend', 'send'],
    ['src/use.ts', 'importedGet', 'get'],
    ['src/use.ts', 'namedGet', 'get'],
  ]) {
    it(name!, () => expect(calls(file!, name!)).toContain(`${method}@src/types.ts`));
  }
  for (const name of ['shadow', 'changed', 'genericUse', 'uncertain']) {
    it(`does not give ${name} the unrelated Client type`, () => {
      expect(calls('src/negative.ts', name)).not.toContain('get@src/types.ts');
    });
  }
  it('refreshes imported calls when the factory return type changes', async () => {
    const file = path.join(root, 'src/factory.ts');
    fs.writeFileSync(file, `import type { Client } from './other';\nexport function make(): Client { return {} as Client; }`);
    await cg.sync();
    expect(calls('src/use.ts', 'namedGet')).toContain('get@src/other.ts');
    expect(calls('src/use.ts', 'namedGet')).not.toContain('get@src/types.ts');
  }, 90_000);
});
