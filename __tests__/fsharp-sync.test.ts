/**
 * A sync of an F# project holds what a full index of the same files holds,
 * whatever file the answer to a name rests on.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

type Files = Record<string, string>;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    if (content === null) {
      fs.rmSync(file);
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** Every edge but `contains`, by what it joins. */
function edges(cg: CodeGraph): string[] {
  const nodes = cg.getFiles().flatMap((f) => cg.getNodesInFile(f.path));
  const shown = new Map(nodes.map((n) => [n.id, `${n.filePath}:${n.startLine} ${n.name}`]));
  return cg.getOutgoingEdgesFrom([...shown.keys()]).filter((e) => e.kind !== 'contains')
    .map((e) => `${e.kind} ${shown.get(e.source)} -> ${shown.get(e.target)} ${JSON.stringify(e.metadata?.oneOf ?? '')}`).sort();
}

async function indexed(files: Files): Promise<{ dir: string; cg: CodeGraph }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-sync-'));
  dirs.push(dir);
  write(dir, files);
  return { dir, cg: await CodeGraph.init(dir, { index: true }) };
}

/** What is there after `edit` is synced, and what a full index of the same files has; `before` is what was there. */
async function synced(files: Files, edit: Record<string, string | null>): Promise<{ before: string[]; sync: string[]; full: string[] }> {
  const { dir, cg } = await indexed(files);
  const before = edges(cg);
  write(dir, edit);
  await cg.sync();
  const sync = edges(cg);
  cg.close();
  const after = Object.fromEntries(Object.entries({ ...files, ...edit }).filter((e): e is [string, string] => e[1] !== null));
  const fresh = await indexed(after);
  const full = edges(fresh.cg);
  fresh.cg.close();
  return { before, sync, full };
}

const text = (body: string): string => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>\n`;
const compile = (...files: string[]): string => `<ItemGroup>${files.map((f) => `<Compile Include="${f}" />`).join('')}</ItemGroup>`;
const reference = (project: string): string => `<ItemGroup><ProjectReference Include="${project}" /></ItemGroup>`;

describe('a sync after an edit of a project file', () => {
  const base: Files = {
    'Lib/Lib.fsproj': text(compile('Data.fs')),
    'Lib/Data.fs': 'module Lib.Data\nlet load x = x\n',
    'App/App.fsproj': text(compile('Main.fs')),
    'App/Main.fs': 'module App.Main\nlet run () = Lib.Data.load 1\n',
  };
  const lib = '$(MSBuildThisFileDirectory)../Lib/Lib.fsproj';
  const cases: Array<[string, Files, Record<string, string | null>]> = [
    ['adds a reference in Directory.Build.props', { ...base, 'App/Directory.Build.props': text('') }, { 'App/Directory.Build.props': text(reference(lib)) }],
    ['takes one out of Directory.Build.props', { ...base, 'App/Directory.Build.props': text(reference(lib)) }, { 'App/Directory.Build.props': text('') }],
    ['adds Directory.Build.targets', base, { 'App/Directory.Build.targets': text(reference(lib)) }],
    ['removes Directory.Build.targets', { ...base, 'App/Directory.Build.targets': text(reference(lib)) }, { 'App/Directory.Build.targets': null }],
    ['adds one in an imported file', { ...base, 'App/App.fsproj': text(`<Import Project="Shared.projitems" />${compile('Main.fs')}`), 'App/Shared.projitems': text('') },
      { 'App/Shared.projitems': text(reference(lib)) }],
    ['adds one in a C# project between the two', { ...base, 'App/App.fsproj': text(`${compile('Main.fs')}${reference('../Mid/Mid.csproj')}`), 'Mid/Mid.csproj': text('') },
      { 'Mid/Mid.csproj': text(reference('../Lib/Lib.fsproj')) }],
    ['adds a package to paket.references', { ...base, 'App/paket.references': 'Other\n' }, { 'App/paket.references': 'Other\nLib\n' }],
  ];
  for (const [name, files, edit] of cases) {
    it(name, async () => {
      const { before, sync, full } = await synced(files, edit);
      expect(full).not.toEqual(before);
      expect(sync).toEqual(full);
    });
  }
});

describe('a sync after an edit of a type another file\'s value has', () => {
  const types = 'module Types\ntype B1() =\n    member _.Solo(x: int) = 1\n    member _.Size = 1\ntype B2() =\n    member _.Other(x: int) = 1\n    member _.Weight = 1\n';
  const use = 'module Use\nlet f (d: Der.D) = d.Solo 1\nlet g (d: Der.D) = d.Size\nlet h (d: Der.D) = d.Other 1\nlet i (d: Der.D) = d.Weight\n';
  const files = (der: string): Files => ({ 'App.fsproj': text(compile('Types.fs', 'Der.fs', 'Use.fs')), 'Types.fs': types, 'Der.fs': der, 'Use.fs': use });
  const derived = (b: string): string => `module Der\ntype D() =\n    inherit Types.${b}()\n`;
  const named = (b: string): string => `module Der\ntype D = Types.${b}\n`;
  const cases: Array<[string, string, string]> = [
    ['which now inherits another', derived('B1'), derived('B2')],
    ['which is another name of another', named('B1'), named('B2')],
  ];
  for (const [name, was, now] of cases) {
    it(name, async () => {
      const { before, sync, full } = await synced(files(was), { 'Der.fs': now });
      expect(full).not.toEqual(before);
      expect(sync).toEqual(full);
    });
  }

  it('that a record expression copies', async () => {
    const files = (r: string): Files => ({
      'App.fsproj': text(compile('Types.fs', 'Make.fs', 'Use.fs')),
      'Types.fs': 'module Types\ntype R1 = { Name: string; One: int }\ntype R2 = { Name: string; Two: int }\n',
      'Make.fs': `module Make\nlet first () : Types.${r} = failwith ""\n`,
      'Use.fs': 'module Use\nlet renamed () =\n    let r = Make.first ()\n    { r with Name = "x" }\n',
    });
    const { before, sync, full } = await synced(files('R1'), files('R2'));
    expect(full).not.toEqual(before);
    expect(sync).toEqual(full);
  });

  it('declared in C#', async () => {
    const cs = (b: string): Files => ({
      'Lib/Lib.csproj': text(''),
      'Lib/D.cs': `namespace Lib;\npublic class B1 { public int Solo(int x) => 1; }\npublic class B2 { public int Other(int x) => 1; }\npublic class D : ${b} { }\n`,
      'App/App.fsproj': text(`${compile('Use.fs')}${reference('../Lib/Lib.csproj')}`),
      'App/Use.fs': 'module Use\nlet f (d: Lib.D) = d.Solo 1\nlet h (d: Lib.D) = d.Other 1\n',
    });
    const { before, sync, full } = await synced(cs('B1'), cs('B2'));
    expect(full).not.toEqual(before);
    expect(sync).toEqual(full);
  });
});
