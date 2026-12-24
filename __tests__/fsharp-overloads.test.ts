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

describe('F# calls of a type that has methods the project does not declare', () => {
  const calls = indexed({
    'App.fs': `module App
open System.IO
open System.Text
type StringBuilder with
    member sb.Append(x: int64, y: string) = sb
type Writer() =
    inherit StringWriter()
    member _.WriteLine(x: int64) = ()
    member _.WriteLine(x: int, y: int) = ()
type Plain() =
    member _.Equals(x: int64) = true
    member _.ToString(x: int) = "x"
type Shown() =
    override _.ToString() = "shown"
let append (sb: StringBuilder) = sb.Append(1, "s")
let converted (w: Writer) = w.WriteLine 1
let exact (w: Writer) = w.WriteLine 1L
let impossible (w: Writer) = w.WriteLine "s"
let shown (p: Plain) = p.ToString()
let equal (p: Plain) = p.Equals("s")
let equalNumber (p: Plain) = p.Equals(1L)
let overridden (s: Shown) = s.ToString()
`,
  });

  it('are one of what the call may mean, where it takes an argument only converted', () => {
    expect(calls('App.fs', 'append')).toEqual(['Append@5 one of 2']);
    expect(calls('App.fs', 'converted')).toEqual(['WriteLine@8 one of 2']);
  });

  it('are not what it means where a method of the project takes the arguments as they are', () => {
    expect(calls('App.fs', 'exact')).toEqual(['WriteLine@8']);
  });

  it('are what it means where no method of the project takes them', () => {
    expect(calls('App.fs', 'impossible')).toEqual([]);
  });

  it('are the ones of System.Object for every type', () => {
    expect(calls('App.fs', 'shown')).toEqual([]);
    expect(calls('App.fs', 'equal')).toEqual([]);
    expect(calls('App.fs', 'equalNumber')).toEqual(['Equals@11']);
    expect(calls('App.fs', 'overridden')).toEqual(['ToString@14']);
  });
});

describe('F# calls of what extends a base type', () => {
  const calls = indexed({
    'App.fs': `module App
type Der() =
    member _.Walk(x: obj) = 1
type Der2() =
    inherit Der()
type Der3() =
    inherit System.IO.StringWriter()
[<AutoOpen>]
module Extensions =
    type Der with
        member _.Walk(x: int) = 2
        member _.Fresh(x: string) = 3
    type System.IO.StringWriter with
        member _.Shout(x: string) = 4
    type System.Object with
        member _.Anything() = 5
let walk (d: Der2) = d.Walk 1
let fresh (d: Der2) = d.Fresh "s"
let shout (d: Der3) = d.Shout "s"
let anything (d: Der2) = d.Anything()
`,
  });

  it('are found on a value of a type that inherits it', () => {
    expect(calls('App.fs', 'walk')).toEqual(['Walk@11']);
    expect(calls('App.fs', 'fresh')).toEqual(['Fresh@12']);
    expect(calls('App.fs', 'shout')).toEqual(['Shout@14']);
    expect(calls('App.fs', 'anything')).toEqual(['Anything@16']);
  });
});

describe('F# declarations marked `internal`', () => {
  const friendly = (assembly: string): string =>
    `module Shop.${assembly}\n[<assembly: System.Runtime.CompilerServices.InternalsVisibleTo("App")>]\ndo ()\ntype T() =\n  member internal _.M(x: int) = "int"\n  member _.M(x: obj) = "obj"\n`;
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Lib.fs', 'Own.fs']),
    'Lib/Lib.fs': `module Shop.Lib
type T() =
  member internal _.M(x: int) = "int"
  member _.M(x: obj) = "obj"
[<AutoOpen>]
module Shown =
  let pick x = x
[<AutoOpen>]
module Hidden =
  let internal pick x = x
module internal Inner =
  let deep x = x
`,
    'Lib/Own.fs': 'module Shop.Own\nlet own () = Shop.Lib.T().M 1\nlet ownDeep () = Shop.Lib.Inner.deep 1\n',
    'Friend/Friend.fsproj': project(['Friend.fs']),
    'Friend/Friend.fs': friendly('Friend'),
    'Listed/Listed.fsproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Listed.fs" /><InternalsVisibleTo Include="App" /></ItemGroup></Project>',
    'Listed/Listed.fs': friendly('Listed').replace(/\[<assembly.*\n.*\n/, ''),
    'Other/Other.fsproj': project(['Other.fs']),
    'Other/Other.fs': friendly('Other').replace('"App"', '"Else"'),
    'App/App.fsproj': project(['App.fs'], ['../Lib/Lib.fsproj', '../Friend/Friend.fsproj', '../Listed/Listed.fsproj', '../Other/Other.fsproj']),
    'App/App.fs': `module App
open Shop.Lib
let foreign () = Shop.Lib.T().M 1
let picked () = pick 1
let deep () = Shop.Lib.Inner.deep 1
let friend () = Shop.Friend.T().M 1
let listed () = Shop.Listed.T().M 1
let other () = Shop.Other.T().M 1
`,
  }, ({ filePath, startLine }) => `${filePath}@${startLine}`);

  it('are seen by the project that declares them', () => {
    expect(calls('Lib/Own.fs', 'own')).toEqual(['Lib/Lib.fs@3']);
    expect(calls('Lib/Own.fs', 'ownDeep')).toEqual(['Lib/Lib.fs@12']);
  });

  it('are not seen by another', () => {
    expect(calls('App/App.fs', 'foreign')).toEqual(['Lib/Lib.fs@4']);
    expect(calls('App/App.fs', 'picked')).toEqual(['Lib/Lib.fs@7']);
    expect(calls('App/App.fs', 'deep')).toEqual([]);
    expect(calls('App/App.fs', 'other')).toEqual(['Other/Other.fs@6']);
  });

  it('are seen by one their own names in `InternalsVisibleTo`', () => {
    expect(calls('App/App.fs', 'friend')).toEqual(['Friend/Friend.fs@5']);
    expect(calls('App/App.fs', 'listed')).toEqual(['Listed/Listed.fs@3']);
  });
});

describe('C# declarations F# code does not see', () => {
  const shop = (assembly: string, attribute = ''): string => `using System.Runtime.CompilerServices;
${attribute}
namespace ${assembly};
public class T {
  private int Hidden(int x) => 1;
  public int Hidden(object x) => 2;
  internal int Own(int x) => 1;
  public int Own(object x) => 2;
  int Unmarked(int x) => 1;
  public int Unmarked(object x) => 2;
}
`;
  const empty = '<Project Sdk="Microsoft.NET.Sdk" />\n';
  const calls = indexed({
    'Lib/Lib.csproj': empty,
    'Lib/T.cs': shop('Lib'),
    'Lib/Parts.cs': 'namespace Lib;\npublic partial class Parts {\n  public int First() => 1;\n}\n',
    'Lib/Rest.cs': 'namespace Lib;\npartial class Parts {\n  public int Second() => 1;\n}\n',
    'Friend/Friend.csproj': empty,
    'Friend/T.cs': shop('Friend', '[assembly: System.CLSCompliant(true), InternalsVisibleTo("App, PublicKey=00")]'),
    'Listed/Listed.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><AssemblyAttribute Include="System.Runtime.CompilerServices.InternalsVisibleTo"><_Parameter1>App</_Parameter1></AssemblyAttribute></ItemGroup></Project>\n',
    'Listed/T.cs': shop('Listed'),
    'App/App.fsproj': project(['App.fs'], ['../Lib/Lib.csproj', '../Friend/Friend.csproj', '../Listed/Listed.csproj']),
    'App/App.fs': `module App
let hidden (t: Lib.T) = t.Hidden 1
let unmarked (t: Lib.T) = t.Unmarked 1
let own (t: Lib.T) = t.Own 1
let friend (t: Friend.T) = t.Own 1
let listed (t: Listed.T) = t.Own 1
let second (t: Lib.Parts) = t.Second()
`,
  }, ({ filePath, startLine }) => `${filePath}@${startLine}`);

  it('are not what a call means: `private` ones', () => {
    expect(calls('App/App.fs', 'hidden')).toEqual(['Lib/T.cs@6']);
    expect(calls('App/App.fs', 'unmarked')).toEqual(['Lib/T.cs@10']);
  });

  it('are not what a call means: `internal` ones, but of an assembly that shows them', () => {
    expect(calls('App/App.fs', 'own')).toEqual(['Lib/T.cs@8']);
    expect(calls('App/App.fs', 'friend')).toEqual(['Friend/T.cs@7']);
    expect(calls('App/App.fs', 'listed')).toEqual(['Listed/T.cs@7']);
  });

  it('are none of a type one part of which is `public`', () => {
    expect(calls('App/App.fs', 'second')).toEqual(['Lib/Rest.cs@3']);
  });
});

describe('F# files that declare no module', () => {
  const calls = indexed({
    'tool.fsx': `type Base() =
    member _.Run(x: int) = 1
type Der() =
    inherit Base()
    member _.Run(x: int64) = 2
    member this.Speak() = this.Run 1
let helper x = x
module Inner =
    let nested () = helper 1
type Uses() =
    member _.Go() = helper 1
let run () = Der().Run 1
let inner () = Inner.nested ()
`,
  });

  it('are read as the module F# makes of them', () => {
    expect(calls('tool.fsx', 'run').filter((c) => c.startsWith('Run'))).toEqual(['Run@2']);
    expect(calls('tool.fsx', 'Speak')).toEqual(['Run@2']);
    expect(calls('tool.fsx', 'nested')).toEqual(['helper@7']);
    expect(calls('tool.fsx', 'Go')).toEqual(['helper@7']);
    expect(calls('tool.fsx', 'inner')).toEqual(['nested@9']);
    expect(calls('tool.fsx', 'Der', 'extends')).toEqual(['Base@1']);
  });
});

describe('F# names that a local value takes', () => {
  const calls = indexed({
    'App.fs': `module App
type S =
    static member M(x: int) = 1
    static member M(x: string) = 2
    static member M(x: int * string) = 3
type U =
    | X of (int * string)
    | Y of int * string
let s = 1
let inList () = [ for s in ["x"] -> S.M s ]
let inArray () = [| for s in ["x"] -> S.M s |]
let inSeq () = seq { for s in ["x"] -> S.M s }
let overStruct () =
    let struct (s, _) = struct ("a", 1)
    S.M s
let ofTuple u =
    match u with
    | X (a, b) -> S.M b
    | Y (a, b) -> S.M b
let whole u =
    match u with
    | X a -> S.M a
    | Y _ -> 0
`,
  });

  it('are not the module\'s', () => {
    for (const name of ['inList', 'inArray', 'inSeq', 'overStruct']) {
      expect(calls('App.fs', name).filter((c) => c.startsWith('M@'))).toEqual(['M@3 one of 3', 'M@4 one of 3', 'M@5 one of 3']);
    }
  });

  it('hold what the pattern takes out of a case\'s one field', () => {
    expect(calls('App.fs', 'ofTuple').filter((c) => c.startsWith('M@'))).toEqual(['M@4', 'M@4']);
    expect(calls('App.fs', 'whole').filter((c) => c.startsWith('M@'))).toEqual(['M@5']);
  });
});

describe('F# declarations written for more than one build', () => {
  const calls = indexed({
    'App.fsproj': `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>
<Compile Include="Net6.fs" Condition="'$(TargetFramework)' == 'net6.0'" /><Compile Include="Net10.fs" Condition="'$(TargetFramework)' == 'net10.0'" />
<Compile Include="App.fs" /></ItemGroup></Project>`,
    'Net6.fs': 'module Clock\nlet now () = 6\n',
    'Net10.fs': 'module Clock\nlet now () = 10\n',
    'App.fs': `module App
#if FABLE
type IRow =
    abstract Next: unit -> int
#else
type IRow =
    abstract Next: unit -> int
#endif
#if FAST
let cycle x = x + 1
#else
let cycle x = x
#endif
let twice x = 1
let twice x = 2
#if FABLE
type Rows =
    abstract Walk: unit -> int
#else
type Rows = System.Collections.Generic.IAsyncEnumerable<int>
type System.Collections.Generic.IAsyncEnumerable<'T> with
    member _.Walk() = 1
#endif
let walked (r: Rows) = r.Walk()
let next (r: IRow) = r.Next()
let cycled () = cycle 1
let shadowed () = twice 1
let timed () = Clock.now ()
`,
  }, ({ filePath, startLine }) => `${filePath}@${startLine}`);

  it('are all what a name means, in the branches of an `#if`', () => {
    expect(calls('App.fs', 'next')).toEqual(['App.fs@4', 'App.fs@7']);
    expect(calls('App.fs', 'cycled')).toEqual(['App.fs@10', 'App.fs@12']);
    expect(calls('App.fs', 'walked')).toEqual(['App.fs@18', 'App.fs@22']);
  });

  it('are the last one where one follows the other', () => {
    expect(calls('App.fs', 'shadowed')).toEqual(['App.fs@15']);
  });

  it('are one of so many where they are files of one project', () => {
    expect(calls('App.fs', 'timed')).toEqual(['Net10.fs@2 one of 2', 'Net6.fs@2 one of 2']);
  });
});

describe('F# modules beside a type of their name', () => {
  const calls = indexed({
    'Bag.fsx': 'type Bag = Bag of int with\n  static member Make x = Bag x\n',
    'App.fsproj': project(['Shop.fs']),
    'Shop.fs': `module Shop
let map f x = 0
type Box = { Value: int }
module Box =
    let map f b = 1
    let twice b = map id (map id b)
type Box with
    member b.Mapped = map id b
    member b.Through = Box.map id b
`,
  });

  it('are not around what the type holds', () => {
    expect(calls('Shop.fs', 'twice')).toEqual(['map@5', 'map@5']);
    expect(calls('Shop.fs', 'Mapped')).toEqual(['map@2']);
    expect(calls('Shop.fs', 'Through')).toEqual(['map@5']);
  });

  it('are not a script\'s own, which is around all it holds', () => {
    expect(calls('Bag.fsx', 'Make')).toEqual(['Bag@1']);
  });
});

describe('F# modules opened by themselves', () => {
  const calls = indexed({
    'App.fsproj': project(['Z.fs', 'A.fs', 'App.fs']),
    'Z.fs': 'namespace Shop\n[<AutoOpen>]\nmodule First =\n  let pick x = 1\n',
    'A.fs': 'namespace Shop\n[<AutoOpen>]\nmodule Second =\n  let pick x = 2\n',
    'App.fs': 'module App\nopen Shop\nlet picked () = pick 1\n',
  }, ({ filePath, startLine }) => `${filePath}@${startLine}`);

  it('shadow one another in the order the project compiles them', () => {
    expect(calls('App.fs', 'picked')).toEqual(['A.fs@4']);
  });
});

describe('F# files a project takes by a pattern', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['AssemblyInfo.fs', 'Log.fs']),
    'Lib/AssemblyInfo.fs': 'module AssemblyInfo\nlet version = 1\n',
    'Lib/Log.fs': 'module Common\nlet helper x = x\n',
    'App/App.fsproj': project(['Samples/*.fs" Exclude="Samples/Old.fs;Samples/None.fs', 'App.fs']),
    'App/Samples/Old.fs': 'module Samples\nlet first x = x + 1\n',
    'App/Samples/First.fs': 'module Samples\nlet first x = x\n',
    'App/Samples/Second.fs': 'module MoreSamples\nlet second x = x\n',
    'App/App.fs': 'module App\nlet unseen () = Common.helper 1\nlet seen () = Samples.first 1\nlet seenToo () = MoreSamples.second 1\n',
  });

  it('are those the pattern names, and no others', () => {
    expect(calls('App/App.fs', 'seen')).toEqual(['first@2']);
    expect(calls('App/App.fs', 'seenToo')).toEqual(['second@2']);
    expect(calls('App/App.fs', 'unseen')).toEqual([]);
  });
});
