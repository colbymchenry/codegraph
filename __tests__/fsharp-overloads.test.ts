/**
 * Which overload an F# call reaches, in F# and in C#: read from the
 * declarations of both languages, and marked where they do not settle it.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph, type Node } from '../src';

const project = (files: string[], references: string[] = []): string =>
  `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${files.map((f) => `<Compile Include="${f}" />`).join('')}` +
  `${references.map((r) => `<ProjectReference Include="${r}" />`).join('')}</ItemGroup></Project>\n`;

/** An indexed project: what a declaration of a file calls, as `Name@line`, with how many it is one of where that is not settled. */
function indexed(files: Record<string, string>, shown = ({ name, startLine }: Node): string => `${name}@${startLine}`): (file: string, name: string, kind?: string) => string[] {
  let dir = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-overloads-'));
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return (file, name, kind = 'calls') => {
    const from = cg.getNodesInFile(file).filter((n) => n.name === name);
    return cg.getOutgoingEdgesFrom(from.map((n) => n.id))
      .filter((e) => e.kind === kind)
      .map((e) => {
        const to = cg.getNode(e.target)!;
        const oneOf = e.metadata?.oneOf;
        return `${shown(to)}${oneOf === undefined ? '' : ` one of ${String(oneOf)}`}`;
      })
      .sort();
  };
}

describe('F# calls of C# overloads', () => {
  const calls = indexed({
    'Lib/Lib.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
    'Lib/Stream.cs': `namespace Lib;
public struct Token { }
public struct State { }
public class Stream {
    public Token IndexToken => default;
    public State State => default;
    public void Seek(long index) { }
    public void Seek(Token token) { }
    public int Peek() => 0;
    public int Peek(uint offset) => 0;
    public int Peek(int offset) => 0;
    public string ReadFrom(Token token) => "";
    public string ReadFrom(Token token, bool normalize) => "";
    public void Skip(string text, int times = 1) { }
    public void Skip(params int[] counts) { }
#if FAST
    public void Flush(int size) { }
#else
    public void Flush(int size) { }
#endif
}
public class UserStream<T> : Stream {
    public string ReadFrom(ref State state, bool normalize) => "";
    public string ReadFrom(State state, bool normalize) => "";
    public void BacktrackTo(State state) { }
    public void BacktrackTo(ref State state) { }
}
`,
    'App/App.fsproj': project(['Use.fs'], ['../Lib/Lib.csproj']),
    'App/Use.fs': `module App.Use
open Lib

let seekToken (s: Stream) =
    let start = s.IndexToken
    s.Seek(start)
let seekIndex (s: Stream) = s.Seek(8L)
let peek (s: Stream) = s.Peek()
let peekBack (s: Stream) = s.Peek(-1)
let peekOn (s: Stream) = s.Peek(2u)
let inherited (s: UserStream<int>) =
    let start = s.IndexToken
    s.ReadFrom(start)
let backtrack (s: UserStream<int>) =
    let state = s.State
    s.BacktrackTo(state)
let backtrackByRef (s: UserStream<int>) (state: byref<State>) = s.BacktrackTo(&state)
let readByRef (s: UserStream<int>) (state: byref<State>) = s.ReadFrom(&state, true)
let skipText (s: Stream) = s.Skip("a")
let skipMany (s: Stream) = s.Skip(1, 2, 3)
let flush (s: Stream) = s.Flush(1)
let unknown (s: Stream) offset = s.Peek(offset)
let times = 3
let named (s: Stream) = s.Skip("a", times = 2)
`,
  });
  const at = (name: string): string[] => calls('App/Use.fs', name);

  it('reads the names of C# parameters: `times = 2` fills one, and names nothing of the project', () => {
    expect(at('named')).toEqual(['Skip@14']);
    expect(calls('App/Use.fs', 'named', 'references')).toEqual(['Stream@4']);
  });

  it('by the type of the argument', () => {
    expect(at('seekToken')).toEqual(['Seek@8']);
    expect(at('seekIndex')).toEqual(['Seek@7']);
    expect(at('peekBack')).toEqual(['Peek@11']);
    expect(at('peekOn')).toEqual(['Peek@10']);
  });

  it('by how many arguments are passed', () => {
    expect(at('peek')).toEqual(['Peek@9']);
    expect(at('skipText')).toEqual(['Skip@14']);
    expect(at('skipMany')).toEqual(['Skip@15']);
  });

  it('from the whole chain of base classes', () => {
    expect(at('inherited')).toEqual(['ReadFrom@12']);
  });

  it('by whether the address of a value is passed', () => {
    expect(at('backtrack')).toEqual(['BacktrackTo@25']);
    expect(at('backtrackByRef')).toEqual(['BacktrackTo@26']);
    expect(at('readByRef')).toEqual(['ReadFrom@23']);
  });

  it('reaches both declarations of one method written in two branches of `#if`', () => {
    expect(at('flush')).toEqual(['Flush@17', 'Flush@19']);
  });

  it('links each one left, marked, where the source does not settle it', () => {
    expect(at('unknown')).toEqual(['Peek@10 one of 2', 'Peek@11 one of 2']);
  });
});

describe('F# calls of F# overloads', () => {
  const calls = indexed({
    'App.fsproj': project(['Types.fs', 'Use.fs']),
    'Types.fs': `module App.Types

type INode =
    abstract Assoc : shift: int * key: obj -> INode
    abstract Assoc : edit: int * shift: int * key: obj -> INode
    abstract Clear : unit -> INode
    abstract Clear : int -> INode

type Queue() =
    member _.Insert(x: int) = Queue()
    interface System.IComparable with
        member _.CompareTo other = 0

type IQueue =
    abstract Push : int -> IQueue

type Stack() =
    member this.Push(x: int) = Stack()
    interface IQueue with
        member this.Push x = this :> IQueue

type Shape() =
    abstract Area : int -> int
    default _.Area(scale: int) = scale

type Square() =
    inherit Shape()
    override _.Area(scale: int) = scale * scale

type Repo() =
    member _.Go(text: string, any: obj) = 1
    member _.Go(first: int, second: int) = 2
    static member Go(text: string) = 3

type Item() =
    member _.Id = 1

type Marks() =
    member _.Mark(text: string) = 1
    member _.Mark() = 2

type Bag() =
    member _.Put<'T when 'T : null>(item: 'T) = 1
    member _.Put(item: int64) = 2
    member _.Add(item: 'T) = 1
    member _.Add(item: int64) = 2

type System.Uri with
    static member Make(item: Item) = 1
    static member Make(items: Repo) = 2
`,
    'Use.fs': `module App.Use
open System
open App.Types

let assocTwo (n: INode) = n.Assoc(1, null)
let assocThree (n: INode) = n.Assoc(1, 2, null)
let clear (n: INode) = n.Clear()
let nothing (n: INode) = n.Assoc(null, null)
let onlyNull (m: Marks) = m.Mark(null)
let noMark (m: Marks) = m.Mark()
let push (s: Stack) = s.Push 1
let area (s: Square) = s.Area 2
let negative (r: Repo) = r.Go(-1, 2)
let half (r: Repo) name = r.Go(name, 1)
let ofType () = Repo.Go("a")
let constrained (b: Bag) = b.Put(1)
let generic (b: Bag) = b.Add("a")
let exact (b: Bag) = b.Add(1)
let own () = Uri.Make(Item())
let outside () = Uri.Make(1)
`,
  });
  const at = (name: string): string[] => calls('Use.fs', name);

  it('reads the parameters of an abstract member', () => {
    expect(at('assocTwo')).toEqual(['Assoc@4']);
    expect(at('assocThree')).toEqual(['Assoc@5']);
    expect(at('clear')).toEqual(['Clear@6']);
  });

  it('counts `null` as an argument', () => {
    expect(at('nothing')).toEqual(['Assoc@4']);
    expect(at('onlyNull')).toEqual(['Mark@39']);
    expect(at('noMark')).toEqual(['Mark@40']);
  });

  it('does not reach what a type implements for an interface through the type', () => {
    expect(at('push')).toEqual(['Push@18']);
  });

  it('reaches the override of the value\'s own type', () => {
    expect(at('area')).toEqual(['Area@28']);
  });

  it('counts the arguments after one with a sign', () => {
    expect(at('negative')).toEqual(['Go@32']);
  });

  it('does not take the overload whose known argument fits for one whose other argument is not known', () => {
    expect(at('half')).toEqual(['Go@31 one of 2', 'Go@32 one of 2']);
  });

  it('tells a static member from one on a value', () => {
    expect(at('ofType')).toEqual(['Go@33']);
  });

  it('takes a type parameter for any type only where nothing constrains it', () => {
    expect(at('generic')).toEqual(['Add@45']);
    // F# takes the method an `int` converts to before one whose type parameter stands for it.
    expect(at('exact')).toEqual(['Add@46']);
    expect(at('constrained')).toEqual(['Put@43 one of 2', 'Put@44 one of 2']);
  });

  it('links no extension of an outside type to a call none of them takes', () => {
    expect(at('own')).toEqual(['Make@49']);
    expect(at('outside')).toEqual([]);
  });
});

describe('F# declarations a project reaches by what its file says', () => {
  const library = (id: string): string => `module ${id}\n\nlet check x = x\n`;
  const calls = indexed({
    // A package the repository builds itself.
    'Pack/Shop.Checks.fsproj': project(['Checks.fs']),
    'Pack/Checks.fs': library('Checks'),
    'Sample/Sample.fsproj': '<Project><ItemGroup><Compile Include="Main.fs" /><PackageReference Include="Shop.Checks" Version="1.*" /></ItemGroup></Project>\n',
    'Sample/Main.fs': 'module Main\nopen Checks\n\nlet main () = check 1\n',
    // The same tests compiled by a second project, whose folder holds no source, from a list its build makes.
    'Stub/Stub.fsproj': project(['Stub.fs']),
    'Stub/Stub.fs': library('Stub'),
    'Tests/Tests.fsproj': project(['Tests.fs']),
    'Tests/Tests.fs': 'module Tests\nopen Stub\n\nlet test () = check 1\n',
    'Web/Web.fsproj': '<Project><ItemGroup><Compile Include="@(Linked)" /><ProjectReference Include="$(Root)/Stub/Stub.fsproj" /></ItemGroup></Project>\n',
    // By a pattern.
    'Docs/Docs.fsproj': '<Project><ItemGroup><Compile Include="..\\Samples\\**\\*.fs" /><ProjectReference Include="../Pack/Shop.Checks.fsproj" /></ItemGroup></Project>\n',
    'Samples/Deep/One.fs': 'module One\nopen Checks\n\nlet one () = check 1\n',
    'Samples/Samples.fsproj': project(['Deep/One.fs']),
  });

  it('as a package the repository builds', () => {
    expect(calls('Sample/Main.fs', 'main')).toEqual(['check@3']);
  });

  it('from a project whose list of files cannot be read', () => {
    expect(calls('Tests/Tests.fs', 'test')).toEqual(['check@3']);
  });

  it('from a project that takes its files by a pattern', () => {
    expect(calls('Samples/Deep/One.fs', 'one')).toEqual(['check@3']);
  });
});

describe('F# declarations of a project that is not referenced', () => {
  const calls = indexed({
    'One/One.fsproj': project(['Domain.fs', 'Tests.fs']),
    'One/Domain.fs': 'module Domain\n\ntype Latitude() =\n    static member TryCreate(x: float) = x\n',
    'One/Tests.fs': 'module Tests\nopen Domain\n\nlet one () = Latitude.TryCreate 1.0\n',
    'Two/Two.fsproj': project(['Domain.fs', 'Tests.fs']),
    'Two/Domain.fs': 'module Domain\n\n\ntype Latitude() =\n    static member TryCreate(x: float) = x\n',
    'Two/Tests.fs': 'module Tests\nopen Domain\n\nlet two () = Latitude.TryCreate 1.0\n',
  });

  it('are not what a name means', () => {
    expect(calls('One/Tests.fs', 'one')).toEqual(['TryCreate@4']);
    expect(calls('Two/Tests.fs', 'two')).toEqual(['TryCreate@5']);
  });

  const text = (body: string): string => `<Project>${body}</Project>\n`;
  const above = "$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))";
  const compiled = '<ItemGroup><Compile Include="Data.fs" /><Compile Include="Use.fs" /></ItemGroup>';
  const data = 'module Data\n\ntype Point = { X: int }\nlet place = 1\nlet make x = x\n';
  const use = 'module Use\nopen Data\n\nlet use1 () = make place\nlet use2 () = Result.twice 1\n';
  const files = (dir: string, project: string): Record<string, string> => ({ [`${dir}/Tests.fsproj`]: project, [`${dir}/Data.fs`]: data, [`${dir}/Use.fs`]: use });
  const reached = indexed({
    // Every project is read with the props file above the one beside it, which names no project.
    'Directory.Build.props': text(''),
    'tests/Directory.Build.props': text(`<Import Project="${above}" />`),
    ...files('tests/A', text(compiled)),
    ...files('tests/B', text(compiled)),
    // What only the build knows may bring anything, and is no reason to prefer what it may bring.
    ...files('tests/C', text(`<Import Project="$(Shared)" /><ItemGroup><ProjectReference Include="$(Other)" /></ItemGroup>${compiled}`)),
    ...files('tests/D', text(compiled)),
    'play.fsx': 'module Result =\n    let twice x = x\n',
    'perf.fsx': 'let make x = Data.make x\n',
  }, ({ filePath, name }) => `${filePath} ${name}`);

  it('are not what a name means where a project of its own declares it, whatever the build may add', () => {
    for (const dir of ['A', 'B', 'C', 'D']) {
      expect(reached(`tests/${dir}/Use.fs`, 'use1')).toEqual([`tests/${dir}/Data.fs make`]);
      expect(reached(`tests/${dir}/Use.fs`, 'use1', 'references')).toEqual([`tests/${dir}/Data.fs place`]);
    }
  });

  it('are found from a script, past what the script calls the same', () => {
    expect(reached('perf.fsx', 'make').length).toBeGreaterThan(0);
  });

  it('a script\'s neither, in a file a project compiles', () => {
    expect(reached('tests/A/Use.fs', 'use2')).toEqual([]);
  });
});
