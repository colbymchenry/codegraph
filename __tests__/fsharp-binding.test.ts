/**
 * A name means what the F# compiler says it means, where two declarations
 * share it: a method called with no arguments, a type beside a generic one of
 * its name, a loop variable beside a module value, a .NET type beside a
 * project's namesake, and a name a signature file starts or stops showing.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const project = (...files: string[]): string =>
  `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${files.map((f) => `<Compile Include="${f}" />`).join('')}</ItemGroup></Project>\n`;

function write(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-binding-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

/** What `name` of `file` links to: `calls Pop@4`, the line telling namesakes apart. */
function links(cg: CodeGraph, file: string, name: string): string[] {
  const from = cg.getNodesInFile(file).filter((n) => n.name === name);
  return cg.getOutgoingEdgesFrom(from.map((n) => n.id))
    .filter((e) => e.kind !== 'contains')
    .map((e) => {
      const to = cg.getNode(e.target)!;
      return `${e.kind} ${to.name}@${to.filePath}:${to.startLine}`;
    })
    .sort();
}

/** An indexed project, and `links` in it, for the tests of one `describe`. */
function indexed(files: Record<string, string>): (file: string, name: string) => string[] {
  let dir = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = write(files);
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return (file, name) => links(cg, file, name);
}

describe('F# calls with no arguments', () => {
  const at = indexed({
    'App.fsproj': project('Stack.fs'),
    'Stack.fs': `module App.Stack

type State(items: int list) =
    member _.Pop() = List.head items
    member _.Pop(count: int) = List.take count items
    static member Make(count: int) = State([ count ])
    static member Make() = State([])

let none (s: State) = s.Pop()
let spaced (s: State) = s.Pop ()
let one (s: State) = s.Pop(2)
let makeNone () = State.Make()
let makeOne () = State.Make(1)
let chained () = State.Make().Pop()
`,
  });

  it('takes the overload without parameters for `()`', () => {
    expect(at('Stack.fs', 'none')).toContain('calls Pop@Stack.fs:4');
    expect(at('Stack.fs', 'spaced')).toContain('calls Pop@Stack.fs:4');
    expect(at('Stack.fs', 'makeNone')).toEqual(['calls Make@Stack.fs:7']);
    expect(at('Stack.fs', 'chained')).toEqual(['calls Make@Stack.fs:7', 'calls Pop@Stack.fs:4']);
  });

  it('still takes the overload with parameters for an argument', () => {
    expect(at('Stack.fs', 'one')).toContain('calls Pop@Stack.fs:5');
    expect(at('Stack.fs', 'makeOne')).toEqual(['calls Make@Stack.fs:6']);
  });
});

describe('F# types that share a name and differ in their type parameters', () => {
  const at = indexed({
    'App.fsproj': project('Types.fs', 'Use.fs'),
    'Types.fs': `namespace App

[<Measure>]
type m

type Log<'a>(x: 'a) =
    member _.Get() = x
    static member Make(x: 'a) = Log<'a>(x)

type Log() =
    member _.Get() = 0
    static member Make(x: int) = Log()

type Log<'a, 'b>(x: 'a, y: 'b) =
    member _.Get() = y

type Wrap<'a>(x: 'a) =
    member _.Get() = x

type Vec<[<Measure>] 'u>(x: float<'u>) =
    member _.Get() = x

type Vec() =
    member _.Get() = 0.0
`,
    'Use.fs': `module App.Use
open App

let one (l: Log<int>) = l.Get()
let none (l: Log) = l.Get()
let two (l: Log<int, Log>) = l.Get()
let postfix (l: int Log) = l.Get()
let full (l: App.Log<int>) = l.Get()
let rooted (l: global.App.Log<int>) = l.Get()
let nested (l: Map<string, Log<int>>) = 1
let build () = Log<int>(1)
let buildNew () = new Log<int>(1)
let buildNone () = Log()
let onBuilt () = (Log<int>(1)).Get()
let bound () =
    let l = Log<int>(1)
    l.Get()
let through () = Log<int>.Make 1
let throughNone () = Log.Make 1
let inferred () = Wrap(1)
let measured (v: Vec<m>) = v.Get()
let unmeasured (v: Vec) = v.Get()
let made () : Log<int> = failwith "no"
let onMade () = (made ()).Get()

type Derived() =
    inherit Log<int>(1)

let onDerived (d: Derived) = d.Get()
`,
    'Box.cs': `namespace Shop
{
    public class Box { public int Size() { return 0; } }
    public class Box<T> { public int Size() { return 1; } }
}
`,
    'Cs.fs': `module App.Cs
open Shop

let one (b: Box<int>) = b.Size()
let none (b: Box) = b.Size()
`,
  });

  it('takes the type declared with as many type parameters as are written', () => {
    expect(at('Use.fs', 'one')).toEqual(['calls Get@Types.fs:7', 'references Log@Types.fs:6']);
    expect(at('Use.fs', 'none')).toEqual(['calls Get@Types.fs:11', 'references Log@Types.fs:10']);
    expect(at('Use.fs', 'two')).toContain('calls Get@Types.fs:15');
    expect(at('Use.fs', 'two')).toContain('references Log@Types.fs:14');
    expect(at('Use.fs', 'postfix')).toEqual(['calls Get@Types.fs:7', 'references Log@Types.fs:6']);
    expect(at('Use.fs', 'full')).toEqual(['calls Get@Types.fs:7', 'references Log@Types.fs:6']);
    expect(at('Use.fs', 'rooted')).toContain('calls Get@Types.fs:7');
    expect(at('Use.fs', 'nested')).toEqual(['references Log@Types.fs:6']);
  });

  it('references every type a signature writes, two of one name included', () => {
    expect(at('Use.fs', 'two')).toEqual(['calls Get@Types.fs:15', 'references Log@Types.fs:10', 'references Log@Types.fs:14']);
  });

  it('builds that type, and types the value by it', () => {
    expect(at('Use.fs', 'build')).toContain('instantiates Log@Types.fs:6');
    expect(at('Use.fs', 'buildNew')).toContain('instantiates Log@Types.fs:6');
    expect(at('Use.fs', 'buildNone')).toEqual(['instantiates Log@Types.fs:10']);
    expect(at('Use.fs', 'onBuilt')).toContain('calls Get@Types.fs:7');
    expect(at('Use.fs', 'bound')).toContain('calls Get@Types.fs:7');
    expect(at('Use.fs', 'onMade')).toContain('calls Get@Types.fs:7');
  });

  it('reaches a static member through it', () => {
    expect(at('Use.fs', 'through')).toContain('calls Make@Types.fs:8');
    expect(at('Use.fs', 'throughNone')).toEqual(['calls Make@Types.fs:12']);
  });

  it('takes a generic type written without type arguments, where no other has the name', () => {
    expect(at('Use.fs', 'inferred')).toEqual(['instantiates Wrap@Types.fs:17']);
  });

  it('counts a unit of measure, which F# writes among the type arguments', () => {
    expect(at('Use.fs', 'measured')).toContain('references Vec@Types.fs:20');
    expect(at('Use.fs', 'measured')).toContain('calls Get@Types.fs:21');
    expect(at('Use.fs', 'unmeasured')).toEqual(['calls Get@Types.fs:24', 'references Vec@Types.fs:23']);
  });

  it('inherits from it', () => {
    expect(at('Use.fs', 'Derived')).toContain('extends Log@Types.fs:6');
    expect(at('Use.fs', 'onDerived')).toContain('calls Get@Types.fs:7');
  });

  it('tells C# types apart the same way', () => {
    expect(at('Cs.fs', 'one')).toEqual(['calls Size@Box.cs:4', 'references Box@Box.cs:4']);
    expect(at('Cs.fs', 'none')).toEqual(['calls Size@Box.cs:3', 'references Box@Box.cs:3']);
  });
});

describe('F# loop variables', () => {
  const at = indexed({
    'App.fsproj': project('Store.fs'),
    'Store.fs': `module App.Store

let target = "disk"
let last = 3
let items = [ 1 ]
let show x = x

let up () =
    for target = 0 to 3 do
        printfn "%d" target
let down () =
    for target = 3 downto 0 do
        show target
let bounds () =
    for last = 0 to last + 1 do
        printfn "%d" last
let each () =
    for items in id items do
        printfn "%d" items
let after () =
    for target = 0 to 3 do
        ()
    show target
`,
  });

  it('are what their name means inside the loop', () => {
    expect(at('Store.fs', 'up')).toEqual([]);
    expect(at('Store.fs', 'down')).toEqual(['calls show@Store.fs:6']);
  });

  it('are not in scope in what the loop runs over, nor after it', () => {
    expect(at('Store.fs', 'bounds')).toEqual(['references last@Store.fs:4']);
    expect(at('Store.fs', 'each')).toEqual(['references items@Store.fs:5']);
    expect(at('Store.fs', 'after')).toEqual(['calls show@Store.fs:6', 'references target@Store.fs:3']);
  });
});

describe('F# names of .NET types a project has a namesake of', () => {
  const at = indexed({
    'App.fsproj': project('Global.fs', 'Use.fs'),
    'Global.fs': `namespace global

type Queue() =
    member _.Take() = 1
`,
    'Utils.vb': `Public Class Utils
    Public Shared Function Parse(s As String) As Integer
        Return 1
    End Function
End Class
`,
    'Shop.vb': `Namespace Shop
    Public Class Prices
        Public Shared Function Load(s As String) As Integer
            Return 1
        End Function
    End Class
End Namespace
`,
    'List.cs': 'public class List { public int Size() { return 0; } }\n',
    'Use.fs': `module App.Use
open System

let read (s: string) = Int32.Parse s
let readVb (s: string) = Utils.Parse s
let loadVb (s: string) = Shop.Prices.Load s
let make () = System.Collections.Generic.List<int>()
let queue () = System.Collections.Generic.Queue()
let own () = List()
let ownRooted () = global.List()
let ownQueue () = Queue()
let onOwn (l: List) = l.Size()
`,
  });

  it('do not link to a namesake in another scope, whatever its language', () => {
    expect(at('Use.fs', 'read')).toEqual([]);
    expect(at('Use.fs', 'make')).toEqual([]);
    expect(at('Use.fs', 'queue')).toEqual([]);
  });

  it('link to what the project declares where the name is written for it', () => {
    expect(at('Use.fs', 'readVb')).toEqual(['calls Parse@Utils.vb:2']);
    expect(at('Use.fs', 'loadVb')).toEqual(['calls Load@Shop.vb:3']);
    expect(at('Use.fs', 'own')).toEqual(['instantiates List@List.cs:1']);
    expect(at('Use.fs', 'ownRooted')).toEqual(['instantiates List@List.cs:1']);
    expect(at('Use.fs', 'ownQueue')).toEqual(['instantiates Queue@Global.fs:3']);
    expect(at('Use.fs', 'onOwn')).toContain('calls Size@List.cs:1');
  });
});

describe('F# types two opened modules both declare', () => {
  const at = indexed({
    'App.fsproj': project('A.fs', 'B.fs', 'Use.fs', 'Reversed.fs'),
    'A.fs': 'module App.A\n\ntype T() =\n    member _.Go() = 1\n    static member Make() = T()\n',
    'B.fs': 'module App.B\n\ntype T() =\n    member _.Go() = 2\n    static member Make() = T()\n',
    'Use.fs': `module App.Use
open App.B
open App.A

let onValue (t: T) = t.Go()
let onType () = T.Make()
let onMade () = T.Make().Go()
let written (t: App.B.T) = t.Go()
`,
    'Reversed.fs': `module App.Reversed
open App.A
open App.B

let onValue (t: T) = t.Go()
let onType () = T.Make()
let onMade () = T.Make().Go()
`,
  });

  it('mean the one opened last, its members included', () => {
    expect(at('Use.fs', 'onValue')).toEqual(['calls Go@A.fs:4', 'references T@A.fs:3']);
    expect(at('Use.fs', 'onType')).toEqual(['calls Make@A.fs:5']);
    expect(at('Use.fs', 'onMade')).toEqual(['calls Go@A.fs:4', 'calls Make@A.fs:5']);
    expect(at('Use.fs', 'written')).toEqual(['calls Go@B.fs:4', 'references T@B.fs:3']);
    expect(at('Reversed.fs', 'onValue')).toEqual(['calls Go@B.fs:4', 'references T@B.fs:3']);
    expect(at('Reversed.fs', 'onType')).toEqual(['calls Make@B.fs:5']);
    expect(at('Reversed.fs', 'onMade')).toEqual(['calls Go@B.fs:4', 'calls Make@B.fs:5']);
  });
});

describe('F# types a later file declares', () => {
  const at = indexed({
    'App.fsproj': project('Tree.fs', 'Compat.fs'),
    'Tree.fs': `namespace App

type Tree<'a> = { Root: 'a }

module Tree =
    let map f (t: Tree<'a>) = { Tree.Root = f t.Root }

    let grow (t: Queue<int>) = t.Enqueue 1

    type Queue<'a>() =
        member _.Enqueue(x: 'a) = ()
`,
    'Compat.fs': `namespace App

type Tree =
    static member Of x = { Tree.Root = x }
`,
  });

  it('are not what a name written before them means', () => {
    expect(at('Tree.fs', 'map')).toContain('instantiates Tree@Tree.fs:3');
    expect(at('Tree.fs', 'grow')).toEqual([]);
  });
});

describe('F# members C# and VB.NET declare', () => {
  const at = indexed({
    'App.fsproj': project('Use.fs'),
    'Vb/Lib.vbproj': '<Project><PropertyGroup><RootNamespace>Acme.Vb</RootNamespace></PropertyGroup></Project>\n',
    'Vb/Rates.vb': `Namespace Money
    Public Class Rates
        Public Shared Function Load(s As String) As Integer
            Return 1
        End Function
    End Class
End Namespace
`,
    'Shop.cs': `namespace Shop
{
    public class Box { public int Size() { return 0; } }
    public class Box<T> { public int Size() { return 1; } }
    public class Store
    {
        public Box<int> Full { get; set; }
        public Box Empty() { return null; }
        public Box<string> Filled() { return null; }
    }
}
`,
    'Use.fs': `module App.Use
open Shop
open Acme.Vb

let full (s: Store) = s.Full.Size()
let empty (s: Store) = s.Empty().Size()
let filled (s: Store) = s.Filled().Size()
let opened (s: string) = Money.Rates.Load s
let written (s: string) = Acme.Vb.Money.Rates.Load s
let partial (s: string) = Rates.Load s
`,
  });

  it('give the type their C# declaration states', () => {
    expect(at('Use.fs', 'full')).toContain('calls Size@Shop.cs:4');
    expect(at('Use.fs', 'empty')).toContain('calls Size@Shop.cs:3');
    expect(at('Use.fs', 'filled')).toContain('calls Size@Shop.cs:4');
  });

  it('are inside the root namespace of a VB.NET project', () => {
    expect(at('Use.fs', 'opened')).toEqual(['calls Load@Vb/Rates.vb:3']);
    expect(at('Use.fs', 'written')).toEqual(['calls Load@Vb/Rates.vb:3']);
    expect(at('Use.fs', 'partial')).toEqual([]);
  });
});

describe('F# signature files after a sync', () => {
  const files = {
    'App.fsproj': project('Base.fs', 'Lib.fsi', 'Lib.fs', 'Use.fs'),
    'Base.fs': 'module App.Base\n\nlet parse (s: string) = 1\n',
    'Lib.fs': 'module App.Lib\n\nlet parse (s: string) = 2\nlet other = 3\n',
    'Use.fs': 'module App.Use\nopen App.Base\nopen App.Lib\n\nlet go (s: string) = parse s\n',
  };
  const hidden = 'module App.Lib\n\nval other: int\n';
  const shown = 'module App.Lib\n\nval other: int\nval parse: string -> int\n';

  it.each([
    ['starts to show', hidden, shown, 'Base.fs', 'Lib.fs'],
    ['stops showing', shown, hidden, 'Lib.fs', 'Base.fs'],
  ])('link a name as a full index does when a signature %s it', async (_, before, after, first, then) => {
    const dir = write({ ...files, 'Lib.fsi': before });
    const cg = await CodeGraph.init(dir, { index: true });
    try {
      expect(links(cg, 'Use.fs', 'go')).toEqual([`calls parse@${first}:3`]);
      fs.writeFileSync(path.join(dir, 'Lib.fsi'), after);
      await cg.sync();
      expect(links(cg, 'Use.fs', 'go')).toEqual([`calls parse@${then}:3`]);
    } finally {
      cg.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
