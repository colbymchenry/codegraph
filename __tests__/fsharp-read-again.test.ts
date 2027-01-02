/**
 * What `type A = B` declares can rest on another file, which may be indexed or
 * edited after the one that says it. It is declared again once every file is in
 * the index, without reading its own file again: one that has become unreadable
 * by then is no error, and is declared as any other.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

// A pass-through `stat`, so a present file can be made unreadable on every platform.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

const PROJECT = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Types.fs" /><Compile Include="Use.fs" /></ItemGroup></Project>\n';
const WITH_ORDER = 'namespace Depot\ntype Order = { Id: int }\n';
const WITHOUT_ORDER = 'namespace Depot\ntype Other = { Id: int }\n';

describe('an F# file that cannot be read once it has been', () => {
  let dir: string;
  let cg: CodeGraph | undefined;
  const stat = vi.mocked(fsp.stat);
  const realStat = stat.getMockImplementation()!;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-read-again-'));
    fs.writeFileSync(path.join(dir, 'App.fsproj'), PROJECT);
    fs.writeFileSync(path.join(dir, 'Use.fs'), 'module App.Use\nopen Depot\ntype Basket = Order\n');
  });

  afterEach(() => {
    stat.mockImplementation(realStat);
    cg?.close();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** From when the index asks what each `type A = B` is, `Use.fs` cannot be read. */
  function lockUseOnceRead(): void {
    const resolver = (cg as unknown as { resolver: { declareFsharp: () => Promise<void> } }).resolver;
    const declare = resolver.declareFsharp.bind(resolver);
    vi.spyOn(resolver, 'declareFsharp').mockImplementation(() => {
      stat.mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => path.basename(String(file)) === 'Use.fs'
        ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
        : (realStat as (...args: unknown[]) => unknown)(file, ...rest)) as typeof fsp.stat);
      return declare();
    });
  }

  const basket = (): string[] => cg!.getNodesInFile('Use.fs').filter((n) => n.name === 'Basket').map((n) => n.kind);

  it('is declared by what the others say in a full index', async () => {
    fs.writeFileSync(path.join(dir, 'Types.fs'), WITH_ORDER);
    cg = await CodeGraph.init(dir);
    lockUseOnceRead();
    expect((await cg.indexAll()).errors).toEqual([]);
    expect(basket()).toEqual(['type_alias']);
  });

  it('is declared by what the others say in a sync', async () => {
    fs.writeFileSync(path.join(dir, 'Types.fs'), WITHOUT_ORDER);
    cg = await CodeGraph.init(dir, { index: true });
    expect(basket()).toEqual(['union']);
    fs.writeFileSync(path.join(dir, 'Types.fs'), WITH_ORDER);
    lockUseOnceRead();
    expect((await cg.sync()).failedFilePaths).toBeUndefined();
    expect(basket()).toEqual(['type_alias']);
  });
});
