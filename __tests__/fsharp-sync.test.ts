/**
 * A sync of an F# project holds what a full index of the same files holds,
 * whatever file the answer to a name rests on.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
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

describe('a sync after an edit that adds and removes no name', () => {
  const project = { 'App.fsproj': text(compile('Lib.fs', 'Use.fs')) };
  const tools = (attribute: string): string => `namespace Lib\n${attribute}\nmodule Tools =\n    let helper x = x\n`;
  const shape = (attribute: string): string => `namespace Lib\n${attribute}\ntype Shape =\n    | Round\n    | Flat\nmodule Other =\n    let Round = 1\n`;
  const unqualified = 'module Use\nopen Lib\nlet run () = helper 1\n';
  const two = (first: string, second: string): string => `namespace Lib\nmodule A =\n    let helper x = x\n${first}module B =\n    let other x = x\n${second}`;
  const built = (first: string, second: string): string =>
    `namespace Lib\nmodule Tools =\n#if ${first}\n    let helper x = x\n#endif\n    let other x = x\n#if ${second}\n    let helper x = x + 1\n#endif\n`;
  const cases: Array<[string, Files, Record<string, string>]> = [
    ['stops a module from opening itself', { ...project, 'Lib.fs': tools('[<AutoOpen>]'), 'Use.fs': unqualified }, { 'Lib.fs': tools('') }],
    ['makes a module open itself', { ...project, 'Lib.fs': tools(''), 'Use.fs': unqualified }, { 'Lib.fs': tools('[<AutoOpen>]') }],
    ['makes a union\'s cases need its name', { ...project, 'Lib.fs': shape(''), 'Use.fs': 'module Use\nopen Lib.Other\nopen Lib\nlet pick () = Round\n' },
      { 'Lib.fs': shape('[<RequireQualifiedAccess>]') }],
    ['renames the namespace', { ...project, 'Lib.fs': tools(''), 'Use.fs': 'module Use\nlet run () = Lib.Tools.helper 1\n' },
      { 'Lib.fs': tools('').replace('namespace Lib', 'namespace Kit') }],
    ['hides a function', { ...project, 'Lib.fs': tools(''), 'Use.fs': 'module Use\nopen Lib.Tools\nlet run () = helper 1\n' },
      { 'Lib.fs': tools('').replace('let helper', 'let private helper') }],
    ['moves a function to another module', { ...project, 'Lib.fs': two('    let extra x = x\n', ''), 'Use.fs': 'module Use\nopen Lib.A\nopen Lib.B\nlet run () = Lib.A.extra 1\n' },
      { 'Lib.fs': two('', '    let extra x = x\n') }],
    ['declares a name once more, in a module opened later', { ...project, 'Lib.fs': two('', '    let more x = x\n'), 'Use.fs': 'module Use\nopen Lib.A\nopen Lib.B\nlet run () = helper 1\n' },
      { 'Lib.fs': two('', '    let more x = x\n').replace('let other', 'let helper') + '    let other x = x\n' }],
    ['moves a function to another build', { ...project, 'Lib.fs': built('FAST', '!FAST'), 'Use.fs': 'module Use\nopen Lib.Tools\n#if FAST\nlet run () = helper 1\n#endif\n' },
      { 'Lib.fs': built('!FAST', 'FAST') }],
  ];
  for (const [name, files, edit] of cases) {
    it(`that ${name}`, async () => {
      const { before, sync, full } = await synced(files, edit);
      expect(full).not.toEqual(before);
      expect(sync).toEqual(full);
    });
  }
});

describe('a sync in a process that has synced before', () => {
  it('reads anew what an F# type is, for the C# that passes one', async () => {
    const tag = (implemented: string): string => `module Lib.Tag\nopen System\ntype Tag() =\n    interface ${implemented}\n`;
    const client = (again: string): string => `using Lib;\nclass Client { void Run(Service.Service s) { s.M(new Tag.Tag()); }${again} }\n`;
    const files: Files = {
      'Lib/Lib.fsproj': text(compile('Tag.fs', 'Service.fs')),
      'Lib/Tag.fs': tag('IDisposable with member _.Dispose() = ()'),
      'Lib/Service.fs': 'module Lib.Service\nopen System\ntype Service() =\n    member _.M(x: IDisposable) = 1\n    member _.M(x: IAsyncDisposable) = 2\n    member _.M(x: ICloneable) = 3\n',
      'App/App.csproj': text(reference('../Lib/Lib.fsproj')),
      'App/Client.cs': client(''),
    };
    const { dir, cg } = await indexed(files);
    write(dir, { 'App/Client.cs': client(' ') });
    await cg.sync();
    const called = (): string[] => edges(cg).filter((e) => e.startsWith('calls App/Client.cs'));
    expect(called()).toEqual(['calls App/Client.cs:2 Run -> Lib/Service.fs:4 M ""']);
    write(dir, { 'App/Client.cs': client(''), 'Lib/Tag.fs': tag('ICloneable with member _.Clone() = box 1') });
    await cg.sync();
    const now = called();
    cg.close();
    expect(now).toEqual(['calls App/Client.cs:2 Run -> Lib/Service.fs:6 M ""']);
  });
});

describe('a sync that was stopped after it stored a file', () => {
  it('is finished by the next one', async () => {
    const files: Files = {
      'App.fsproj': text(compile('Lib.fs', 'Use.fs')),
      'Lib.fs': 'namespace Lib\n[<AutoOpen>]\nmodule Tools =\n    let helper x = x\n    type Box() =\n        member _.Put(x: int) = 1\n',
      'Use.fs': 'module Use\nopen Lib\nlet run () = helper 1\nlet put (b: Box) = b.Put 1\n',
    };
    const edit = { 'Lib.fs': 'namespace Lib\n\nmodule Tools =\n    let helper x = x\n    type Box() =\n        member _.Put(x: int) = 1\n' };
    const { dir, cg } = await indexed(files);
    const before = edges(cg);
    write(dir, edit);
    await expect(cg.sync({ onProgress: (p) => { if (p.phase === 'resolving') throw new Error('stopped'); } })).rejects.toThrow('stopped');
    await cg.sync();
    const sync = edges(cg);
    cg.close();
    const fresh = await indexed({ ...files, ...edit });
    const full = edges(fresh.cg);
    fresh.cg.close();
    expect(full).not.toEqual(before);
    expect(sync).toEqual(full);
  });
});

describe('a store of another shape', () => {
  it('is replaced by the sync that finds it', async () => {
    const files: Files = { 'Lib.fs': 'module Lib\ntype Box() =\n    member _.Put(x: int) = 1\n    member _.Put(x: string) = 2\n', 'Use.fs': 'module Use\nlet put (b: Lib.Box) = b.Put 1\n' };
    const { dir, cg } = await indexed(files);
    const store = new DatabaseSync(path.join(dir, '.codegraph', 'fsharp.db'));
    store.exec('DROP TABLE files; CREATE TABLE files (file TEXT PRIMARY KEY, facts BLOB NOT NULL); DELETE FROM meta WHERE key = \'shape\';');
    store.close();
    write(dir, { 'Lib.fs': files['Lib.fs'] + '    member _.Put(x: float) = 3\n', 'Use.fs': files['Use.fs'] + 'let again (b: Lib.Box) = b.Put "a"\n' });
    await cg.sync();
    const sync = edges(cg);
    cg.close();
    expect(sync.filter((e) => e.includes(' Put '))).toEqual([
      'calls Use.fs:2 put -> Lib.fs:3 Put ""',
      'calls Use.fs:3 again -> Lib.fs:4 Put ""',
    ]);
  });
});

describe('a sync after an edit that gives `type A = B` a type to name, or takes it away', () => {
  /** Every declaration by where and what it is, and every edge, `contains` too. */
  const graph = (cg: CodeGraph): string[] => {
    const nodes = cg.getFiles().flatMap((f) => cg.getNodesInFile(f.path));
    const shown = new Map(nodes.map((n) => [n.id, `${n.filePath}:${n.startLine} ${n.kind} ${n.name}`]));
    return [
      ...shown.values(),
      ...cg.getOutgoingEdgesFrom([...shown.keys()]).map((e) => `${e.kind} ${shown.get(e.source)} -> ${shown.get(e.target)}`),
    ].sort();
  };
  const use = 'module App.Use\nopen Depot\ntype Basket = Order\nlet take (b: Basket) = 1\nlet made () = Order\n';
  const project = text(compile('Types.fs', 'Use.fs'));
  const withType = 'namespace Depot\ntype Order = { Id: int }\n';
  const without = 'namespace Depot\ntype Other = { Id: int }\n';
  const cases: Array<[string, string, string, string]> = [
    ['a type of the name appears: the union of one case becomes another name of it', without, withType, 'Use.fs:3 type_alias Basket'],
    ['the type of the name goes: the other name becomes a union of one case', withType, without, 'Use.fs:3 union Basket'],
  ];
  it.each(cases)('%s', async (_name, was, is, basket) => {
    const files: Files = { 'App.fsproj': project, 'Types.fs': was, 'Use.fs': use };
    const { dir, cg } = await indexed(files);
    const before = graph(cg);
    write(dir, { 'Types.fs': is });
    await cg.sync();
    const sync = graph(cg);
    // A sync that finds each declared as it is read extracts no file again.
    const extracted = (): string[] => cg.getFiles().map((f) => `${f.path} ${f.indexedAt}`);
    const once = extracted();
    await cg.sync();
    expect(extracted()).toEqual(once);
    cg.close();
    const fresh = await indexed({ ...files, 'Types.fs': is });
    const full = graph(fresh.cg);
    fresh.cg.close();
    expect(before).not.toContain(basket);
    expect(full).toContain(basket);
    expect(sync).toEqual(full);
  });
});

describe('a sync after an edit of the file that writes `type A = B`', () => {
  const files: Files = {
    'App.fsproj': text(compile('Types.fs', 'Use.fs', 'Main.fs')),
    'Types.fs': 'namespace Depot\ntype Order = { Id: int }\n',
    'Use.fs': 'module App.Use\nopen Depot\ntype Basket = Order\ntype Marker = Stamp\n',
    'Main.fs': 'module App.Main\nopen App.Use\nlet take (b: Basket) = b.Id\nlet made () = Stamp\n',
  };
  const edited = files['Use.fs']!.replace('type Basket', 'let first = 1\ntype Basket');
  const links = (cg: CodeGraph): string[] => ['take', 'made'].flatMap((name) => {
    const from = cg.getNodesInFile('Main.fs').find((n) => n.name === name)!;
    return cg.getOutgoingEdges(from.id).filter((e) => e.kind !== 'contains').map((e) => {
      const to = cg.getNode(e.target)!;
      return `${name}: ${e.kind} ${to.filePath}:${to.startLine} ${to.kind} ${to.name}`;
    });
  }).sort();

  it('declares each as before, with every link to it from another file', async () => {
    const { dir, cg } = await indexed(files);
    write(dir, { 'Use.fs': edited });
    await cg.sync();
    const sync = links(cg);
    const counted = cg.getFiles().find((f) => f.path === 'Use.fs')!.nodeCount;
    cg.close();
    const fresh = await indexed({ ...files, 'Use.fs': edited });
    const full = links(fresh.cg);
    const countedInFull = fresh.cg.getFiles().find((f) => f.path === 'Use.fs')!.nodeCount;
    fresh.cg.close();
    expect(full).toEqual([
      'made: references Use.fs:5 enum_member Stamp',
      'take: references Types.fs:2 field Id',
      'take: references Use.fs:4 type_alias Basket',
    ]);
    expect(sync).toEqual(full);
    expect(counted).toBe(countedInFull);
  });
});

describe('a sync after an edit that moves the name .NET gives an F# declaration', () => {
  const tools = (load: string, fetch: string): string => `module Domain.Tools\n${load}\nlet load (x: int) = 11\n${fetch}\nlet fetch (x: int) = 22\n`;
  const named = (name: string): string => `[<CompiledName("${name}")>]`;
  const files = (lib: string, call: string): Files => ({
    'Lib/Lib.fsproj': text(compile('Tools.fs')),
    'Lib/Tools.fs': lib,
    'App/App.csproj': text(reference('../Lib/Lib.fsproj')),
    'App/Client.cs': `using Domain;\nnamespace App;\npublic class Client\n{\n    public int Run() => ${call};\n}\n`,
    'App/Page.razor': `@using Domain\n<p>@Shown()</p>\n@code {\n    int Shown() => ${call};\n}\n`,
  });
  const shape = (round: string): string => `module Domain.Tools\ntype Shape =\n    | ${round}\n    | Flat\n`;
  const pick = 'Tools.pick(1)';
  // What each call from C# and from Razor is of, by the line it is declared on: null for nothing of the project.
  const cases: Array<[string, string, string, string, number | null, number | null]> = [
    ['swaps the names of two functions', tools(named('pick'), named('alt')), tools(named('alt'), named('pick')), pick, 3, 5],
    ['swaps them back', tools(named('alt'), named('pick')), tools(named('pick'), named('alt')), pick, 5, 3],
    ['gives a function the name that is called', tools('', ''), tools(named('pick'), ''), pick, null, 3],
    ['gives it another name than the one called', tools(named('pick'), ''), tools(named('alt'), ''), pick, 3, null],
    ['takes the name away', tools(named('pick'), ''), tools('', ''), pick, 3, null],
    ['takes the name away from a function called by its own', tools(named('pick'), ''), tools('', ''), 'Tools.load(1)', null, 3],
    ['gives a name to one called by its own', tools('', ''), tools(named('pick'), ''), 'Tools.load(1)', 3, null],
    ['renames the namespace to the one that is opened', tools(named('pick'), '').replace('Domain', 'Other'), tools(named('pick'), ''), pick, null, 3],
    ['gives a union case a field', shape('Round'), shape('Round of int'), 'Tools.Shape.NewRound(1).Tag', null, 3],
  ];
  it.each(cases)('%s', async (_name, was, is, call, from, to) => {
    const { dir, cg } = await indexed(files(was, call));
    const called = (graph: readonly string[]): Array<number | null> => ['App/Client.cs', 'App/Page.razor'].map((file) => {
      // The module and the type a call is made through are declared above what it calls.
      const lines = graph.filter((e) => e.includes(` ${file}:`)).flatMap((e) => /-> Lib\/Tools\.fs:(\d+)/.exec(e)?.[1] ?? []).map(Number);
      return lines.find((line) => line > 2) ?? null;
    });
    expect(called(edges(cg))).toEqual([from, from]);
    write(dir, { 'Lib/Tools.fs': is });
    await cg.sync();
    const sync = edges(cg);
    const extracted = (): string[] => cg.getFiles().map((f) => `${f.path} ${f.indexedAt}`);
    const once = extracted();
    await cg.sync();
    expect(extracted()).toEqual(once);
    expect(edges(cg)).toEqual(sync);
    cg.close();
    const fresh = await indexed(files(is, call));
    const full = edges(fresh.cg);
    fresh.cg.close();
    expect(called(full)).toEqual([to, to]);
    expect(sync).toEqual(full);
  });
});

describe('a sync after an edit elsewhere of what decides a call from C# or Razor', () => {
  const project: Files = {
    'Lib/Lib.fsproj': text(compile('Types.fs', 'Lib.fs')),
    'App/App.csproj': text(reference('../Lib/Lib.fsproj')).replace('NET.Sdk', 'NET.Sdk.Web'),
  };
  const types = 'namespace Lib\ntype Shape() =\n    member _.Go() = 1\ntype Other() =\n    member _.Go() = 2\n';
  const put: Files = {
    ...project,
    'Lib/Types.fs': types,
    'Lib/Lib.fs': 'namespace Lib\ntype Service() =\n    member _.Put(x: Shape) = 1\n    member _.Put(x: Other) = 2\n',
  };
  const tool: Files = { ...project, 'Lib/Types.fs': 'namespace Lib\ntype Tool() =\n    static member Go() = 1\ntype Second() =\n    static member Go() = 2\n', 'Lib/Lib.fs': 'module Lib.Empty\n' };
  const calls = (code: string, before = '', usings = ''): Files => ({
    'App/Client.cs': `${usings}partial class Client { ${before} void Run(Lib.Service s) { ${code} } }\n`,
    'App/Page.razor': `<p>text</p>\n@code {\n    ${before}\n    void Run(Lib.Service s) { ${code} }\n}\n`,
  });
  const disposed = (implemented: string): string => `namespace Lib\nopen System\ntype Tag() =\n    interface ${implemented}\n`;
  // What the files that call name of F#, before the edit and after it.
  const cases: Array<[string, Files, Files, string[], string[]]> = [
    ['a type of F# implements another interface', {
      ...project,
      'Lib/Types.fs': disposed('IDisposable with member _.Dispose() = ()'),
      'Lib/Lib.fs': 'namespace Lib\nopen System\ntype Service() =\n    member _.Put(x: IDisposable) = 1\n    member _.Put(x: ICloneable) = 2\n',
      ...calls('s.Put(new Lib.Tag());'),
    }, { 'Lib/Types.fs': disposed('ICloneable with member _.Clone() = box 1') }, ['Put@4', 'Tag@3'], ['Put@5', 'Tag@3']],
    ['a class of C# inherits another F# type', { ...put, 'App/Square.cs': 'class Square : Lib.Shape { }\n', ...calls('s.Put(new Square());') },
      { 'App/Square.cs': 'class Square : Lib.Other { }\n' }, ['Put@3'], ['Put@4']],
    ['a method of C# gives another F# type', { ...put, 'App/Help.cs': 'static class Help { public static Lib.Shape Make() => null; }\n', ...calls('s.Put(Help.Make());') },
      { 'App/Help.cs': 'static class Help { public static Lib.Other Make() => null; }\n' }, ['Put@3'], ['Put@4']],
    ['a field another part of the class declares has another type', { ...put, 'App/Holder.cs': 'partial class Client { Lib.Shape item; }\n', 'App/Client.cs': 'partial class Client { void Run(Lib.Service s) { s.Put(item); } }\n' },
      { 'App/Holder.cs': 'partial class Client { Lib.Other item; }\n' }, ['Put@3'], ['Put@4']],
    ['a function of F# gives another type', { ...project, 'Lib/Types.fs': types, 'Lib/Lib.fs': 'module Lib.Make\nlet one (x: int) : Shape = Shape()\n', ...calls('Lib.Make.one(1).Go();') },
      { 'Lib/Lib.fs': 'module Lib.Make\nlet one (x: int) : Other = Other()\n' }, ['Go@3', 'one@2'], ['Go@5', 'one@2']],
    ['a method of C# gives an F# type for one of C#', {
      ...project, 'Lib/Types.fs': types, 'Lib/Lib.fs': 'module Lib.Empty\n',
      'App/Help.cs': 'class Mine { public void Go() { } }\nstatic class Help { public static Mine Make() => null; }\n', ...calls('Help.Make().Go();'),
    }, { 'App/Help.cs': 'class Mine { public void Go() { } }\nstatic class Help { public static Lib.Shape Make() => null; }\n' }, [], ['Go@3']],
    ['a `global using` opens a namespace of F#', { ...tool, 'App/Usings.cs': 'global using System;\n', 'App/Client.cs': 'class Client { void Run() { Tool.Go(); } }\n' },
      { 'App/Usings.cs': 'global using Lib;\n' }, [], ['Go@3']],
    ['a `global using` stands for another type', { ...tool, 'App/Usings.cs': 'global using Named = Lib.Tool;\n', 'App/Client.cs': 'class Client { void Run() { new Named(); Named.Go(); } }\n' },
      { 'App/Usings.cs': 'global using Named = Lib.Second;\n' }, ['Go@3', 'Tool@2'], ['Go@5', 'Second@4']],
    ['a `global using` stands for a type of F# no longer', { ...tool, 'App/Usings.cs': 'global using Named = Lib.Tool;\n', 'App/Mine.cs': 'class Mine { }\n', 'App/Client.cs': 'class Client { void Run() { new Named(); } }\n' },
      { 'App/Usings.cs': 'global using Named = Mine;\n' }, ['Tool@2'], []],
    ['a type a `using` stands for comes to be declared', { ...tool, 'App/Client.cs': 'using Named = Lib.Third;\nclass Client { void Run() { new Named(); } }\n' },
      { 'Lib/Lib.fs': 'namespace Lib\ntype Third() = class end\n' }, [], ['Third@2']],
    ['`_Imports.razor` opens a namespace of F#', { ...tool, 'App/_Imports.razor': '@using System\n', 'App/Page.razor': '<p>text</p>\n@code {\n    void Run() { Tool.Go(); }\n}\n' },
      { 'App/_Imports.razor': '@using System\n@using Lib\n' }, [], ['Go@3']],
    ['`_Imports.razor` gives a type of F# a name', { ...tool, 'App/_Imports.razor': '@using System\n', 'App/Page.razor': '<p>text</p>\n@code {\n    void Run() { new Named(); }\n}\n' },
      { 'App/_Imports.razor': '@using System\n@using Named = Lib.Tool\n' }, [], ['Tool@2']],
  ];

  it.each(cases)('%s', async (_name, files, edit, from, to) => {
    const { dir, cg } = await indexed(files);
    // What the calls name of F#, of every file that calls: one that is not read again shows what it named before.
    const meant = (graph: readonly string[]): string[] => [...new Set(graph.filter((e) => / App\/(Client\.cs|Page\.razor):.* -> /.test(e)).flatMap((e) => {
      const to = /-> Lib\/\w+\.fs:(\d+) (\w+)/.exec(e);
      return to && to[2] !== 'Service' ? [`${to[2]}@${to[1]}`] : [];
    }))].sort();
    expect(meant(edges(cg))).toEqual(from);
    write(dir, edit);
    await cg.sync();
    const sync = edges(cg);
    // Each edge by the row it was written to, and each file by when it was read: a second sync writes and reads none.
    const written = (): unknown => {
      const db = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
      const rows = db.prepare('SELECT id FROM edges ORDER BY id').all().map((row) => row.id);
      db.close();
      return { rows, read: cg.getFiles().map((f) => `${f.path} ${f.indexedAt}`) };
    };
    const once = written();
    await cg.sync();
    expect(written()).toEqual(once);
    cg.close();
    const fresh = await indexed({ ...files, ...edit });
    const full = edges(fresh.cg);
    fresh.cg.close();
    expect(meant(full)).toEqual(to);
    expect(sync).toEqual(full);
  });
});

describe('what a sync resolves again after an edit of an F# file', () => {
  const lib = ['namespace Lib', 'open System', 'type Cat() =', '    member _.Go(x: int) = 1', '    member _.Go(x: string) = 2', 'module Make =', '    let one (x: int) = Cat()'];
  const files: Files = {
    'Lib/Lib.fsproj': text(compile('Lib.fs', 'Dog.fs', 'Use.fs')),
    'Lib/Lib.fs': lib.join('\n'),
    'Lib/Dog.fs': 'namespace Lib\ntype Dog() =\n    member _.Run() = 1\n',
    'Lib/Use.fs': 'module Lib.Use\nlet use1 () = (Make.one 1).Go(1)\nlet use2 (c: Cat) = c.Go "a"\nlet use3 (d: Dog) = d.Run()\n',
    'App/App.csproj': text(reference('../Lib/Lib.fsproj')),
    'App/Client.cs': 'class Client { void Run(Lib.Cat c) { c.Go(1); } }\n',
  };
  const inserted = (at: number, ...lines: string[]): string => [...lib.slice(0, at), ...lines, ...lib.slice(at)].join('\n');
  const edits: Array<[string, string, boolean]> = [
    ['a comment at the end', inserted(7, '// note', '// another'), false],
    ['a comment and blank lines between declarations', inserted(2, '', '/// What it is.', '', '// note'), false],
    ['a comment inside a type', inserted(4, '    // note'), false],
    ['a comment after a last line that ended the file', `${lib.join('\n').trimEnd()}\n// note`, false],
    ['another member', inserted(5, '    member _.Go(x: obj) = 3'), true],
    ['another type of what a function gives, which its body tells', lib.join('\n').replace('(x: int) = Cat()', '(x: int) = x'), true],
    ['another order of two members', [...lib.slice(0, 3), lib[4], lib[3], ...lib.slice(5)].join('\n'), true],
  ];
  it.each(edits)('%s', async (_name, edited, again) => {
    const { dir, cg } = await indexed(files);
    // The row of a call between two files that are not edited: resolved again, it is written again.
    const row = (): unknown => {
      const db = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
      const found = db.prepare("SELECT e.id FROM edges e JOIN nodes n ON n.id = e.target WHERE n.name = 'Run' AND n.language = 'fsharp' AND e.kind = 'calls'").all();
      db.close();
      expect(found).toHaveLength(1);
      return found[0]!.id;
    };
    const before = row();
    write(dir, { 'Lib/Lib.fs': edited });
    await cg.sync();
    expect(row() === before).toBe(!again);
    const sync = edges(cg);
    cg.close();
    const fresh = await indexed({ ...files, 'Lib/Lib.fs': edited });
    const full = edges(fresh.cg);
    fresh.cg.close();
    expect(sync).toEqual(full);
  });
});

describe('a sync after an edit of what a call that names nothing calls', () => {
  const lib = (body: string): string => `module Lib\n${body}`;
  const money = (members: string): string => lib(`type Money(v: int) =\n    member _.V = v\n${members}`);
  const plus = '    static member (+) (a: Money, b: Money) = a\n';
  const builder = (members: string): string => lib(`type Maybe() =\n    member _.Bind(o: int option, f) = Option.bind f o\n    member _.Return(x: int) = Some x\n${members}let maybe = Maybe()\n`);
  const operation = (name: string, method: string): string => `    [<CustomOperation("${name}")>] member _.${method}(x: int option, by: int) = x\n`;
  const sum = 'let f (a: Money) = a + a\nlet g (xs: Money list) = List.sum xs\nlet h (a: Money) = int a\nlet i (a: Money) = -a\n';
  const run = 'let f () = maybe { let! x = Some 1 in return x }\n';
  const grown = 'let f () = maybe { grow 1 }\n';
  const joined = 'let inline f (a: Money) x = let inline call (m: ^m, x: ^i) = ((^m or ^i): (static member Join: _ * _ -> _) (m, x)) in call (a, x)\n';
  const join = (type: string): string => `    static member Join(a: Money, b: ${type}) = a\n`;
  const cases: Array<[string, string, string, string]> = [
    ['an operator is declared', sum, money(''), money(plus)],
    ['an operator is taken away', sum, money(plus), money('')],
    ['an operator is added that is nearer', 'let f (a: Money) = a + 1\n', money('    static member (+) (a: Money, b: obj) = a\n'), money('    static member (+) (a: Money, b: obj) = a\n    static member (+) (a: Money, b: int) = a\n')],
    ['an operator is declared with let too', sum, money(plus), `${money(plus)}let (+) (a: Money) (b: Money) = a\n`],
    ['a prefix operator is declared with let', 'let f (a: int) = !~a\n', lib('let (!!) x = x\n'), lib('let (!~) x = x\n')],
    ['Zero is declared', sum, money(plus), money(`${plus}    static member Zero = Money 0\n`)],
    ['a conversion is declared', sum, money(''), money('    static member op_Explicit (a: Money) : int = 1\n')],
    ['an inline function has another operator to choose', 'let inline f (a: Money) x = a + x\n', money(plus), money(`${plus}    static member (+) (a: Money, b: int) = a\n`)],
    ['the member a trait call names is declared', joined, money(''), money(join('int'))],
    ['a trait call has another member to choose', joined, money(join('int')), money(join('int') + join('string'))],
    ['the builder now has Delay', run, builder(''), builder('    member _.Delay(f: unit -> int option) = f ()\n')],
    ['the builder now has BindReturn', run, builder(''), builder('    member _.BindReturn(o: int option, f) = Option.map f o\n')],
    ['the builder now has a Bind that fits', 'let f () = maybe { let! x = [1] in return x }\n', builder(''), builder('    member _.Bind(o: int list, f: int -> int option) = f 1\n')],
    ['the builder gets a member by extension', run, builder(''), `${builder('')}type Maybe with\n    member _.Run(x: int option) = x\n`],
    ['a custom operation takes the name', grown, builder(`    member _.Yield(()) = Some 1\n${operation('shrink', 'Shrink')}`), builder(`    member _.Yield(()) = Some 1\n${operation('grow', 'Shrink')}`)],
    ['a custom operation moves to another method', grown, builder(`    member _.Yield(()) = Some 1\n${operation('grow', 'Grow')}${operation('shrink', 'Shrink')}`), builder(`    member _.Yield(()) = Some 1\n${operation('shrink', 'Grow')}${operation('grow', 'Shrink')}`)],
  ];
  for (const [name, use, was, now] of cases) {
    it(name, async () => {
      const files = { 'App.fsproj': text(compile('Lib.fs', 'Use.fs')), 'Lib.fs': was, 'Use.fs': `module Use\nopen Lib\n${use}` };
      const { before, sync, full } = await synced(files, { 'Lib.fs': now });
      // By what the line declares: the edit moves lines too.
      const ofUse = (all: string[], declared: string): string[] => all.filter((e) => / Use\.fs:\d+ \w+ -> /.test(e))
        .map((e) => e.replace(/Lib\.fs:(\d+)/, (_, line) => declared.split('\n')[Number(line) - 1]!));
      expect(ofUse(full, now)).not.toEqual(ofUse(before, was));
      expect(sync).toEqual(full);
    });
  }
});
