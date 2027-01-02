/**
 * C# and Razor calls of F# overloads against the C# compiler. Each method of
 * the fixtures ends with the line of the F# method it calls: every F# method
 * returns its own line, and the numbers are what the compiled program printed.
 * Further lines are that method's other declarations, of another branch of an
 * `#if`.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const FIXTURES = path.join(__dirname, 'fixtures', 'fsharp-overloads', 'Csharp');

const FILES: Record<string, string> = { 'Service.fs': 'Lib/Service.fs', 'Client.cs': 'App/Client.cs', 'Page.razor': 'App/Page.razor' };

/**
 * The calls of each file whose method the index leaves open: for the type a call of a library gives, or a method
 * handed on as a value.
 */
const OPEN: Record<string, string[]> = {
  'Client.cs': ['OpenVariable', 'OpenHandedOn', 'OpenInherited', 'OpenMatch'],
  'Page.razor': [],
};

describe('C# and Razor call the F# method the compiler calls', () => {
  let dir = '';
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-from-csharp-'));
    for (const folder of ['Lib', 'App']) fs.mkdirSync(path.join(dir, folder));
    for (const [fixture, place] of Object.entries(FILES)) fs.copyFileSync(path.join(FIXTURES, fixture), path.join(dir, place));
    fs.writeFileSync(path.join(dir, 'Lib', 'Lib.fsproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Service.fs" /></ItemGroup></Project>\n');
    fs.writeFileSync(path.join(dir, 'App', 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><ProjectReference Include="../Lib/Lib.fsproj" /></ItemGroup></Project>\n');
    cg = await CodeGraph.init(dir, { index: true });
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([['Client.cs', 120], ['Page.razor', 3]])('links it from %s, alone where the declarations and the arguments settle it', (fixture, atLeast) => {
    const uses = fs.readFileSync(path.join(FIXTURES, fixture), 'utf8').split(/\r?\n/).flatMap((text, i) => {
      const use = /static string (\w+)\(\).* \/\/ (\d+(?: \d+)*)$/.exec(text);
      return use ? [{ at: i + 1, name: use[1]!, lines: use[2]!.split(' ').map(Number) }] : [];
    });
    expect(uses.length).toBeGreaterThan(atLeast);
    const edges = cg.getOutgoingEdgesFrom(cg.getNodesInFile(FILES[fixture]!).map((n) => n.id));
    const wrong: string[] = [];
    const open: string[] = [];
    for (const { at, name, lines } of uses) {
      const links = edges
        .filter((e) => e.line === at)
        .map((e) => ({ to: cg.getNode(e.target)!, oneOf: e.metadata?.oneOf }))
        .filter(({ to }) => to.language === 'fsharp' && to.kind === 'method');
      const called = links.find(({ to }) => to.startLine === lines[0])?.to.name;
      const overloads = links.filter(({ to }) => to.name === called);
      const linked = [...new Set(overloads.map(({ to }) => to.startLine))].sort((a, b) => a - b);
      if (overloads.some(({ oneOf }) => oneOf !== undefined)) {
        open.push(name);
        if (overloads.some(({ oneOf }) => oneOf !== linked.length)) wrong.push(`${name}: one of ${overloads.map(({ oneOf }) => String(oneOf)).join()}, ${linked.length} linked`);
      } else if (linked.join() !== [...lines].sort((a, b) => a - b).join()) {
        wrong.push(`${name}: ${links.map(({ to }) => to.startLine).join()}, not ${lines.join()}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(open).toEqual(OPEN[fixture]);
  });
});

/** Calls written in C#, with the declarations the compiler calls; `open` where the index leaves one call between those listed. */
type Meant = [calls: string, meant: string[], left?: 'open'];

/** What the index links `calls` to, written in `client` in place of `CALLS`, over a C# project `Base.cs` and an F# one `Service.fs`; and what it is to link. */
async function linkedCalls(base: string, service: string, client: string, calls: readonly Meant[]): Promise<{ linked: unknown[]; meant: unknown[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-csharp-calls-'));
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const project = (inside: string): string => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${inside}</ItemGroup></Project>\n`;
  write('Base/Base.csproj', project(''));
  write('Base/Base.cs', base);
  write('Lib/Lib.fsproj', project('<Compile Include="Service.fs" /><ProjectReference Include="../Base/Base.csproj" />'));
  write('Lib/Service.fs', service);
  write('App/App.csproj', project('<ProjectReference Include="../Lib/Lib.fsproj" /><ProjectReference Include="../Base/Base.csproj" />'));
  write('App/Client.cs', client.replace('CALLS', () => calls.map(([call]) => `        ${call};`).join('\n')));
  const first = client.slice(0, client.indexOf('CALLS')).split('\n').length;
  const cg = await CodeGraph.init(dir, { index: true });
  try {
    const edges = cg.getOutgoingEdgesFrom(cg.getNodesInFile('App/Client.cs').map((n) => n.id)).filter((e) => e.kind === 'calls');
    return {
      linked: calls.map(([call], i) => {
        const links = edges.filter((e) => e.line === first + i);
        const to = links.map((e) => cg.getNode(e.target)!).map((n) => `${path.basename(n.filePath)}:${n.startLine}`).sort();
        return [call, to, links.map((e) => e.metadata?.oneOf)];
      }),
      meant: calls.map(([call, meant, left]) => [call, [...meant].sort(), meant.map(() => (left === 'open' ? meant.length : undefined))]),
    };
  } finally {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('C# calls an F# type that inherits a type of C# or .NET', () => {
  const BASE = `namespace Core
{
    public class Store
    {
        public int Put(string x) => 1;
        public int Put(object a, object b) => 1;
        private int Put(char x) => 1;
    }
}
`;
  const SERVICE = `namespace Domain
type Shelf() =
    inherit Core.Store()
    member _.Put(x: int) = 3
type Failure() =
    inherit System.Exception()
    member _.Equals(x: int) = 6
`;
  const CLIENT = `using Domain;
public static class Client
{
    public static void Run(Shelf shelf, Failure failure)
    {
CALLS
    }
}
`;

  it('links each call to the method the compiler calls, that of the base included', async () => {
    const { linked, meant } = await linkedCalls(BASE, SERVICE, CLIENT, [
      ['shelf.Put(5)', ['Service.fs:4']],
      ['shelf.Put("a")', ['Base.cs:5']],
      ['shelf.Put(1, 2)', ['Base.cs:6']],
      ['shelf.Put(System.IO.File.ReadAllText("a"))', ['Base.cs:5', 'Service.fs:4'], 'open'],
      ['failure.Equals(5)', ['Service.fs:7']],
      ['failure.Equals("a")', []],
    ]);
    expect(linked).toEqual(meant);
  });
});

describe('C# calls an extension method F# declares', () => {
  const BASE = `namespace Core
{
    public class Store
    {
        public int Put(string x) => 1;
    }
    public static class StoreMore
    {
        public static int Both(this Store s) => 1;
    }
}
`;
  const SERVICE = `namespace Domain
open System.Collections.Generic
open System.Runtime.CompilerServices

type IShape =
    abstract Area: unit -> int
type Shape() =
    member _.Side = 1
    interface IShape with
        member _.Area() = 1
type Circle() =
    inherit Shape()
type Money(n: int) =
    member _.Put(x: int) = 1
    member _.Own() = 1

[<Extension>]
type More =
    [<Extension>]
    static member Twice(m: Money) = 1
    [<Extension>]
    static member Twice(m: Shape) = 1
    [<Extension>]
    static member Twice(m: Circle) = 1
    [<Extension>]
    static member Shout(s: string) = 1
    [<Extension>]
    static member Shout(s: obj) = 1
    [<Extension>]
    static member Put(m: Money, x: string) = 1
    [<Extension>]
    static member Put(m: Money, x: int) = 1
    [<Extension>]
    static member Own(m: Money, x: int) = 1
    [<Extension>]
    static member Items(s: IEnumerable<'T>) = 1
    [<Extension>]
    static member Wide(x: int64) = 1
    [<Extension>]
    static member Wide(x: obj) = 1
    [<Extension>]
    static member With(m: Money, n: int) = m
    [<Extension>]
    static member Put(s: Core.Store, x: int) = 1
    [<Extension>]
    static member Side(s: Shape, n: int) = 1
    [<Extension>]
    static member Area(s: Shape) = 1
    [<Extension>]
    static member Paint(s: IShape) = 1
    [<Extension>]
    static member Paint(s: Money) = 1

[<Extension>]
module Functions =
    [<Extension>]
    let plus (m: Money) (n: int) = 1

namespace Domain.Inner
open System.Runtime.CompilerServices

[<Extension>]
type Nearer =
    [<Extension>]
    static member Twice(m: Domain.Money) = 1
    [<Extension>]
    static member Unopened(m: Domain.Money) = 1
`;
  const PARAMETERS = 'Money money, Shape shape, Circle circle, Store store, List<int> items';

  // A member starts at the line of its attribute.
  it('links it where the type of the value has no method that takes the call', async () => {
    const { linked, meant } = await linkedCalls(BASE, SERVICE, `using System.Linq;
using System.Collections.Generic;
using Domain;
using Core;
public static class Client
{
    public static void Run(${PARAMETERS})
    {
CALLS
    }
}
`, [
      ['money.Twice()', ['Service.fs:19']],
      ['new Money(1).Twice()', ['Service.fs:19']],
      ['money?.Twice()', ['Service.fs:19']],
      ['shape.Twice()', ['Service.fs:21']],
      ['circle.Twice()', ['Service.fs:23']],
      ['"a".Shout()', ['Service.fs:25']],
      // A number is boxed for an extension method, and not widened.
      ['5.Shout()', ['Service.fs:27']],
      ['5.Wide()', ['Service.fs:39']],
      ['5L.Wide()', ['Service.fs:37']],
      // A method of the type that takes the call comes first, and one that does not take it is passed over.
      ['money.Put(5)', ['Service.fs:14']],
      ['money.Put("a")', ['Service.fs:29']],
      ['money.Own()', ['Service.fs:15']],
      ['money.Own(5)', ['Service.fs:33']],
      ['store.Put("a")', ['Base.cs:5']],
      ['store.Put(5)', ['Service.fs:43']],
      ['store.Both()', ['Base.cs:9']],
      // A property is not called, and a method that implements an interface's is the interface's alone.
      ['shape.Side(1)', ['Service.fs:45']],
      ['shape.Area()', ['Service.fs:47']],
      ['shape.Paint()', ['Service.fs:49']],
      ['items.Items()', ['Service.fs:35']],
      ['items.Count()', []],
      ['money.With(1).Twice()', ['Service.fs:41', 'Service.fs:19']],
      ['money.plus(5)', ['Service.fs:57']],
    ]);
    expect(linked).toEqual(meant);
  });

  it('takes the one of the nearest namespace in scope', async () => {
    const { linked, meant } = await linkedCalls(BASE, SERVICE, `using Domain;
namespace App
{
    using Domain.Inner;
    public static class Client
    {
        public static void Run(Money money)
        {
CALLS
        }
    }
}
`, [
      ['money.Twice()', ['Service.fs:64']],
      ['money.Unopened()', ['Service.fs:66']],
      ['money.With(1)', ['Service.fs:41']],
    ]);
    expect(linked).toEqual(meant);
  });
});
