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

type Vendor.Sdk.Client with
    static member Make(item: Item) = 1
    static member Make(items: Repo) = 2
`,
    'Use.fs': `module App.Use
open Vendor.Sdk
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
let own () = Client.Make(Item())
let outside () = Client.Make(1)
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

  it('takes the overload F# prefers of those an argument of a type left open fits', () => {
    expect(at('half')).toEqual(['Go@32']);
  });

  it('tells a static member from one on a value', () => {
    expect(at('ofType')).toEqual(['Go@33']);
  });

  it('takes a type parameter for any type only where nothing constrains it', () => {
    expect(at('generic')).toEqual(['Add@45']);
    // F# takes the method an `int` converts to before one whose type parameter stands for it.
    expect(at('exact')).toEqual(['Add@46']);
    // Whether or not an `int` is a type the limited parameter can be, the method it converts to comes first.
    expect(at('constrained')).toEqual(['Put@44']);
  });

  it('links no extension of an outside type to a call none of them takes', () => {
    expect(at('own')).toEqual(['Make@49']);
    expect(at('outside')).toEqual([]);
  });
});

describe('F# overloads that extensions of one type add in several modules', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Ext.fs']),
    'Lib/Ext.fs': `namespace Lib

type Builder() =
    member _.Zero() = 0

[<AutoOpen>]
module LowPriority =
    type Builder with
        static member Run(x: obj, y: int) = 1
        static member Run(x: string, y: int) = 2
        member this.LowText() = Builder.Run("s" + "t", 1)
        member this.LowObj() = Builder.Run(1 + 2, 1)

[<AutoOpen>]
module HighPriority =
    type Builder with
        static member Run(x: int, y: int) = 3
        member this.HighText() = Builder.Run("s" + "t", 1)
        member this.HighInt() = Builder.Run(1 + 2, 1)
        member this.HighObj() = Builder.Run(1.0 + 2.0, 1)
`,
  });
  const at = (name: string): string[] => calls('Lib/Ext.fs', name);

  it('takes none an extension written further down adds', () => {
    expect(at('LowText')).toEqual(['Run@10']);
    expect(at('LowObj')).toEqual(['Run@9']);
  });

  it('chooses among those of every extension in scope', () => {
    expect(at('HighText')).toEqual(['Run@10']);
    expect(at('HighInt')).toEqual(['Run@17']);
    expect(at('HighObj')).toEqual(['Run@9']);
  });
});

describe('F# overloads told apart by what a lambda given to them gives', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Bind.fs']),
    'Lib/Bind.fs': `namespace Lib

type Code<'T> = { Run: unit -> 'T }

type Builder() =
    member _.Return(x: 'T) : Code<'T> = { Run = fun () -> x }

[<AutoOpen>]
module Low =
    type Builder with
        member inline _.Bind< ^M, 'R, 'U when ^M: (member Value: 'R)>(m: ^M, k: 'R -> Code<'U>) : Code<'U> =
            k ((^M: (member Value: 'R) m))

[<AutoOpen>]
module High =
    type Builder with
        member _.Bind(m: 'R option, k: 'R -> Code<'U>) : Code<'U> = k m.Value
        member this.Map(m: 'R option, f) = this.Bind(m, (fun v -> this.Return(f v)))
        member this.Same(m: 'R option) = this.Bind(m, (fun v -> this.Return v))

module Use =
    let builder = Builder()
    let viaOption (m: int option) = builder.Bind(m, (fun v -> builder.Return(v + 1)))
    let viaLazy (m: Lazy<int>) = builder.Bind(m, (fun v -> builder.Return(v + 1)))
`,
  });
  const at = (name: string): string[] => calls('Lib/Bind.fs', name).filter((to) => to.startsWith('Bind@'));

  it('takes the one F# prefers of those that take the lambda', () => {
    expect(at('Map')).toEqual(['Bind@17']);
    expect(at('Same')).toEqual(['Bind@17']);
    expect(at('viaOption')).toEqual(['Bind@17']);
  });

  it('takes the only one whose first parameter the value fits', () => {
    expect(at('viaLazy')).toEqual(['Bind@11']);
  });
});

describe('F# overloads that take a type written with `| null`', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
open System
type DisposableNull = IDisposable | null
type AsyncDisposableNull = IAsyncDisposable | null
type Sink =
    static member Take(x: IDisposable | null) = 1
    static member Take(x: IAsyncDisposable | null) = 2
    static member Hold(x: DisposableNull) = 3
    static member Hold(x: AsyncDisposableNull) = 4
let reader (s: System.IO.StringReader) = Sink.Take(s)
let held (s: System.IO.StringReader) = Sink.Hold(s)
`,
  });

  it('read it as the type', () => {
    expect(calls('Lib/Use.fs', 'reader')).toEqual(['Take@6']);
    expect(calls('Lib/Use.fs', 'held')).toEqual(['Hold@8']);
  });
});

describe('F# overloads that take a struct tuple', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Sink =
    static member Take(_: struct (int * string), y: int) = 1
    static member Take(_: int * string, y: int) = 2
    static member Keep(_: struct ('a * 'b)) = 3
    static member Keep(_: 'a * 'b) = 4
    static member Keep(_: 'a list) = 5
let viaStruct = Sink.Take(struct (1, "s"), 1)
let viaTuple = Sink.Take((1, "s"), 1)
let keptStruct (pair: struct (int * string)) = Sink.Keep(pair)
let keptTuple (pair: int * string) = Sink.Keep(pair)
let keptList (items: int list) = Sink.Keep(items)
`,
  });

  it('tell it from a tuple and from any other type', () => {
    expect(calls('Lib/Use.fs', 'viaStruct')).toEqual(['Take@3']);
    expect(calls('Lib/Use.fs', 'viaTuple')).toEqual(['Take@4']);
    expect(calls('Lib/Use.fs', 'keptStruct')).toEqual(['Keep@5']);
    expect(calls('Lib/Use.fs', 'keptTuple')).toEqual(['Keep@6']);
    expect(calls('Lib/Use.fs', 'keptList')).toEqual(['Keep@7']);
  });
});

describe('F# overloads given a value whose type the code leaves open', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
open System.Collections.Generic
type Base() = class end
type Exact() = inherit Base()
type Sink =
    static member Take(x: IEnumerator<int -> string>, m: Exact) = 1
    static member Take(x: 'a, m: Base) = 2
    static member Two(x: int, y: string, m: Exact) = 1
    static member Two(x: 'a, y: 'a, m: Base) = 2
type User =
    static member Hole (f: IEnumerator<_>) = Sink.Take(f, Exact())
    static member Bare f = Sink.Take(f, Exact())
    static member Twice a = Sink.Two(a, a, Exact())
    static member Used (f: IEnumerator<_>) = (ignore (f.Current + 1); Sink.Take(f, Exact()))
    static member Listed (f: List<_>) = Sink.Take(f, Exact())
`,
  });
  const at = (name: string): string[] => calls('Lib/Use.fs', name).filter((to) => to.startsWith('Take@') || to.startsWith('Two@'));

  it('take the one F# prefers, which settles the type', () => {
    expect(at('Hole')).toEqual(['Take@6']);
    expect(at('Bare')).toEqual(['Take@6']);
  });

  it('take none that asks one open type to be two', () => {
    expect(at('Twice')).toEqual(['Two@9']);
  });

  it('take none that what the code settled before the call rules out', () => {
    expect(at('Used')).toEqual(['Take@7']);
    expect(at('Listed')).toEqual(['Take@7']);
  });
});

describe('F# overloads whose parameters are typed by their bodies', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Base() = class end
type Exact() = inherit Base()
type Sink =
    static member Lift (f, (x: 'R -> 'T, y: 'R -> 'U), m: Exact) = fun a -> f (x a) (y a)
    static member Lift (f, (x, y), m: Exact) = List.map2 f x y
    static member Lift (f, (x: System.Collections.Generic.IEnumerator<_>, y: System.Collections.Generic.IEnumerator<_>), m: Exact) = f x.Current y.Current
    static member Lift (f: 'T -> 'U -> 'V, (x: 'T, y: 'U), m: Base) = f x y
type User =
    static member ViaFunctions (f, (x: 'R -> 'T, y: 'R -> 'U)) = Sink.Lift (f, (x, y), Exact())
    static member ViaLists (f, (x: int list, y: string list)) = Sink.Lift (f, (x, y), Exact())
    static member ViaEnumerators (f, (x: System.Collections.Generic.IEnumerator<_>, y: System.Collections.Generic.IEnumerator<_>)) = Sink.Lift (f, (x, y), Exact())
    static member ViaOptions (f, (x: int option, y: int option)) = Sink.Lift (f, (x, y), Exact())
`,
  });
  const at = (name: string): string[] => calls('Lib/Use.fs', name).filter((to) => to.startsWith('Lift@'));

  it('take the call as the types F# infers for them say', () => {
    expect(at('ViaFunctions')).toEqual(['Lift@5']);
    expect(at('ViaLists')).toEqual(['Lift@6']);
    expect(at('ViaEnumerators')).toEqual(['Lift@7']);
    expect(at('ViaOptions')).toEqual(['Lift@8']);
  });
});

describe('F# overloads whose type parameters F# infers', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Source() =
    member _.From(o) = isNull o
    member _.From(o: System.Nullable<'a>) = o.HasValue
let nullable (s: Source) = s.From(System.Nullable 1)
let text (s: Source) = s.From "a"
`,
  });

  it('are no less generic than those that list them', () => {
    // F# calls the second: `isNull` limits what the first takes, which nothing written says.
    expect(calls('Lib/Use.fs', 'nullable')).toEqual(['From@3 one of 2', 'From@4 one of 2']);
    expect(calls('Lib/Use.fs', 'text')).toEqual(['From@3']);
  });
});

describe('F# overloads with a limited type parameter inside the type they take', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Base() = class end
type Exact() = inherit Base()
type Sink =
    static member Pair(p: 'a * 'b, m: Base) = 1
    static member Pair<'t, 'u when 't :> System.IDisposable>(p: 't * 'u, m: Exact) = 2
    static member Many(p: 'a list, m: Base) = 3
    static member Many<'t when 't :> System.IDisposable>(p: 't list, m: Exact) = 4
let plain = Sink.Pair((1, "s"), Exact())
let disposable (s: System.IO.MemoryStream) = Sink.Pair((s, "s"), Exact())
let plainList = Sink.Many([1], Exact())
let disposableList (s: System.IO.MemoryStream) = Sink.Many([s], Exact())
`,
  });
  const at = (name: string): string[] => calls('Lib/Use.fs', name).filter((to) => to.startsWith('Pair@') || to.startsWith('Many@'));

  it('take no value of a type outside the limit', () => {
    expect(at('plain')).toEqual(['Pair@5']);
    expect(at('plainList')).toEqual(['Many@7']);
  });

  it('take a value of a type within it', () => {
    expect(at('disposable')).toEqual(['Pair@6']);
    expect(at('disposableList')).toEqual(['Many@8']);
  });
});

describe('F# overloads whose parameter is written as a pattern of several', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Base() = class end
type Exact() = inherit Base()
type Sink =
    static member Trap (f, (x, y), m: Base) = 1
    static member inline Trap (_, (_: 't when 't: null and 't: struct, _: ^u when ^u : null and ^u: struct), m: Exact) = 2
    static member Zip (struct (f: int, x: string), m: Exact) = 3
    static member Zip (struct (f: string, x: string), m: Exact) = 4
    static member Pick ((a: int, b), m: Exact) = 5
    static member Pick ((a: string, b), m: Exact) = 6
let viaTuples (f, (x: int * string, y: int * string)) = Sink.Trap (f, (x, y), Exact())
let viaStruct (a: string) = Sink.Zip (struct (a, "s"), Exact())
let viaPair (b: float) = Sink.Pick (("s", b), Exact())
`,
  });
  const at = (name: string): string[] => calls('Lib/Use.fs', name).filter((to) => /^(Trap|Zip|Pick)@/.test(to));

  it('take the call by the types the parts of the pattern write', () => {
    expect(at('viaStruct')).toEqual(['Zip@8']);
    expect(at('viaPair')).toEqual(['Pick@10']);
  });

  it('do not take what a constraint written in the pattern rules out', () => {
    expect(at('viaTuples')).toEqual(['Trap@5']);
  });
});

describe('F# overloads whose type parameter is to be a struct, a reference type or one with null', () => {
  // Each type, and whether F# takes it for `'t: struct`, `'t: null` and `'t: not struct`.
  const TYPES: ReadonlyArray<readonly [name: string, type: string, struct: boolean, withNull: boolean, reference: boolean]> = [
    ['ofInt', 'int', true, false, false],
    ['ofString', 'string', false, true, true],
    ['ofTuple', 'int * string', false, false, true],
    ['ofStructTuple', 'struct (int * string)', true, false, false],
    ['ofList', 'int list', false, false, true],
    ['ofArray', 'int[]', false, true, true],
    ['ofOption', 'int option', false, false, true],
    ['ofFunction', 'int -> int', false, false, true],
    ['ofRecord', 'Rec', false, false, true],
    ['ofNullClass', 'Nul', false, true, true],
    ['ofStructRecord', 'SRec', true, false, false],
    ['ofDelegate', 'Del', false, true, true],
    ['ofNullable', 'Nullable<int>', false, false, false],
    ['ofResult', 'Result<int, string>', true, false, false],
    ['ofAsync', 'Async<int>', false, false, true],
    ['ofDisposable', 'IDisposable', false, true, true],
    ['ofDate', 'DateTime', true, false, false],
    ['ofUnion', 'Uni', false, false, true],
    ['ofClass', 'Cls', false, false, true],
    ['ofStructUnion', 'SUni', true, false, false],
    ['ofEnum', 'En', true, false, false],
    ['ofInterface', 'IFace', false, false, true],
    ['ofValueOption', 'int voption', true, false, false],
    ['ofObject', 'obj', false, true, true],
    ['ofNetList', 'System.Collections.Generic.List<int>', false, true, true],
    ['ofException', 'exn', false, true, true],
    ['ofMap', 'Map<int, int>', false, false, true],
    ['ofUnit', 'unit', false, false, true],
    ['ofSequence', 'seq<int>', false, true, true],
    ['ofKeyValuePair', 'System.Collections.Generic.KeyValuePair<int, int>', true, false, false],
    ['ofLazy', 'Lazy<int>', false, true, true],
    ['ofTask', 'System.Threading.Tasks.Task<int>', false, true, true],
    ['ofType', 'Type', false, true, true],
    // A type parameter is what its own constraints say it is, and nothing more.
    ["ofStructParameter<'T when 'T: struct>", "'T", true, false, false],
    ["ofNullParameter<'T when 'T: null>", "'T", false, true, true],
    ["ofReferenceParameter<'T when 'T: not struct>", "'T", false, false, true],
    ["ofAnyParameter<'T>", "'T", false, false, false],
    ["ofClassParameter<'T when 'T :> Cls>", "'T", false, false, false],
  ];
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
open System
type Base() = class end
type Exact() = inherit Base()
type Rec = { A: int }
[<AllowNullLiteral>] type Nul() = class end
[<Struct>] type SRec = { B: int }
type Del = delegate of int -> int
type Sink =
    static member S(x: 'a, m: Base) = 1
    static member S<'t when 't: struct>(x: 't, m: Exact) = 2
    static member N(x: 'a, m: Base) = 1
    static member N<'t when 't: null>(x: 't, m: Exact) = 2
    static member R(x: 'a, m: Base) = 1
    static member R<'t when 't: not struct>(x: 't, m: Exact) = 2
type Uni = P | Q of int
type Cls() = class end
[<Struct>] type SUni = SP | SQ of int
type En = E1 = 1 | E2 = 2
type IFace = abstract M: unit -> unit
${TYPES.map(([name, type]) => `let ${name} (v: ${type}) = Sink.S(v, Exact()), Sink.N(v, Exact()), Sink.R(v, Exact())`).join('\n')}
`,
  });

  it.each(TYPES)('%s: %s', (name, _type, struct, withNull, reference) => {
    const taken = calls('Lib/Use.fs', name.replace(/<.*$/, '')).filter((to) => /^[SNR]@/.test(to));
    expect([...taken].sort()).toEqual([withNull ? 'N@13' : 'N@12', reference ? 'R@15' : 'R@14', struct ? 'S@11' : 'S@10']);
  });
});

describe('F# overloads given a value of a type parameter, limited where it is declared', () => {
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Head.fs']),
    'Lib/Head.fs': `module Head
type Base() = class end
type Exact() = inherit Base()
type Sink =
    static member S(x: 'a, m: Base) = 1
    static member S<'t when 't: struct>(x: 't, m: Exact) = 2
    static member N(x: 'a, m: Base) = 1
    static member N<'t when 't: null>(x: 't, m: Exact) = 2
type OfStruct<'T when 'T: struct>() =
    member _.OfType(v: 'T) = Sink.S(v, Exact())
    member _.OfOwnList<'U when 'U: null>() = Sink.N(Unchecked.defaultof<'U>, Exact())
    member _.OfOwnListUnlimited<'U>() = Sink.N(Unchecked.defaultof<'U>, Exact())
type OfAny<'T>() =
    member _.OfTypeUnlimited(v: 'T) = Sink.S(v, Exact())
let whereTaken (v: 'T when 'T: struct) = Sink.S(v, Exact())
let whereTakenWithNull (v: 'T when 'T: null) = Sink.N(v, Exact())
`,
  });

  it.each([
    ['OfType', 'S@6'],
    ['OfOwnList', 'N@8'],
    ['OfOwnListUnlimited', 'N@7'],
    ['OfTypeUnlimited', 'S@5'],
    ['whereTaken', 'S@6'],
    ['whereTakenWithNull', 'N@8'],
  ])('%s', (name, taken) => {
    expect(calls('Lib/Head.fs', name).filter((to) => /^[SN]@/.test(to))).toEqual([taken]);
  });
});

describe('F# overloads given a value of a type the code has yet to settle', () => {
  // A call settles such a type as what the method it takes asks: what one call asked of it, the next finds in it.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Base() = class end
type Exact() = inherit Base()
type Cls() = class end
type Derived() = inherit Cls()
type IFace = abstract M: unit -> unit
type Sink =
    static member S(x: 'a, m: Base) = 1
    static member S<'t when 't: struct>(x: 't, m: Exact) = 2
    static member N(x: 'a, m: Base) = 1
    static member N<'t when 't: null>(x: 't, m: Exact) = 2
    static member R(x: 'a, m: Base) = 1
    static member R<'t when 't: not struct>(x: 't, m: Exact) = 2
    static member Wide(x: obj) = 1
    static member Wide(x: Cls) = 2
    static member Narrow(x: Cls) = 1
    static member Narrow(x: Derived) = 2
    static member Aside(x: obj) = 1
    static member Aside(x: IFace) = 2
    static member Apart(x: int) = 1
    static member Apart(x: Cls) = 2
let flexibleStruct (v: #Cls) = Sink.S(v, Exact())
let flexibleNull (v: #Cls) = Sink.N(v, Exact())
let flexibleReference (v: #Cls) = Sink.R(v, Exact())
let flexibleStructThenReference (v: #Cls) = Sink.S(v, Exact()), Sink.R(v, Exact())
let flexibleReferenceThenStruct (v: #Cls) = Sink.R(v, Exact()), Sink.S(v, Exact())
let flexibleNullThenStruct (v: #Cls) = Sink.N(v, Exact()), Sink.S(v, Exact())
let flexibleStructThenNull (v: #Cls) = Sink.S(v, Exact()), Sink.N(v, Exact())
let flexibleNullThenReference (v: #Cls) = Sink.N(v, Exact()), Sink.R(v, Exact())
let flexibleReferenceThenNull (v: #Cls) = Sink.R(v, Exact()), Sink.N(v, Exact())
let flexibleWide (v: #Cls) = Sink.Wide v
let flexibleNarrow (v: #Cls) = Sink.Narrow v
let flexibleAside (v: #Cls) = Sink.Aside v
let flexibleApart (v: #Cls) = Sink.Apart v
let openStruct v = Sink.S(v, Exact())
let openNull v = Sink.N(v, Exact())
let openReference v = Sink.R(v, Exact())
let openStructThenReference v = Sink.S(v, Exact()), Sink.R(v, Exact())
let openReferenceThenStruct v = Sink.R(v, Exact()), Sink.S(v, Exact())
let openNullThenStruct v = Sink.N(v, Exact()), Sink.S(v, Exact())
let openStructThenNull v = Sink.S(v, Exact()), Sink.N(v, Exact())
let openReferenceThenApart v = Sink.R(v, Exact()), Sink.Apart v
let openNullThenApart v = Sink.N(v, Exact()), Sink.Apart v
let openWide v = Sink.Wide v
let openNarrow v = Sink.Narrow v
let openAside v = Sink.Aside v
`,
  });

  it.each([
    ['flexibleStruct', ['S@9']],
    ['flexibleNull', ['N@11']],
    ['flexibleReference', ['R@13']],
    ['flexibleStructThenReference', ['R@12', 'S@9']],
    ['flexibleReferenceThenStruct', ['R@13', 'S@8']],
    ['flexibleNullThenStruct', ['N@11', 'S@9']],
    ['flexibleStructThenNull', ['N@11', 'S@9']],
    ['flexibleNullThenReference', ['N@11', 'R@13']],
    ['flexibleReferenceThenNull', ['N@11', 'R@13']],
    ['flexibleWide', ['Wide@15']],
    ['flexibleNarrow', ['Narrow@17']],
    ['flexibleAside', ['Aside@19']],
    ['flexibleApart', ['Apart@21']],
    ['openStruct', ['S@9']],
    ['openNull', ['N@11']],
    ['openReference', ['R@13']],
    ['openStructThenReference', ['R@12', 'S@9']],
    ['openReferenceThenStruct', ['R@13', 'S@8']],
    ['openNullThenStruct', ['N@11', 'S@9']],
    ['openStructThenNull', ['N@11', 'S@9']],
    ['openReferenceThenApart', ['Apart@21', 'R@13']],
    ['openNullThenApart', ['Apart@21', 'N@11']],
    ['openWide', ['Wide@15']],
    ['openNarrow', ['Narrow@17']],
    ['openAside', ['Aside@19']],
  ])('%s', (name, taken) => {
    expect(calls('Lib/Use.fs', name).filter((to) => /^(S|N|R|Wide|Narrow|Aside|Apart)@/.test(to))).toEqual(taken);
  });
});

describe('F# overloads that take one type parameter for two arguments', () => {
  // Such a method takes two arguments of one type only: a type the code names without declaring it is no other one.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Base() = class end
type Exact() = inherit Base()
type Sink =
    static member Two(x: 'a, y: 'a, m: Exact) = 1
    static member Two(x: 'a, y: 'b, m: Base) = 2
    static member Pair(((a: 'm, x: 't), (b: 'm, y: 't)), m: Exact) = 1
    static member Pair((x, y), m: Base) = 2
    static member Listed(x: 'a list, y: 'a list, m: Exact) = 1
    static member Listed(x: 'a list, y: 'b list, m: Base) = 2
let viaDifferent (x: int) (y: string) = Sink.Two(x, y, Exact())
let viaSame (x: int) (y: int) = Sink.Two(x, y, Exact())
let viaNamed (x: 'T) (y: 'U) = Sink.Two(x, y, Exact())
let viaNamedSame (x: 'T) (y: 'T) = Sink.Two(x, y, Exact())
let viaListsOfDifferent (x: int list) (y: string list) = Sink.Listed(x, y, Exact())
let viaListsOfSame (x: int list) (y: int list) = Sink.Listed(x, y, Exact())
let viaPairsOfDifferent (x: int * int) (y: int * string) = Sink.Pair((x, y), Exact())
let viaPairsOfSame (x: int * string) (y: int * string) = Sink.Pair((x, y), Exact())
type Holder =
    static member OfNamed (x: 'M * 'T, y: 'M * 'U) = Sink.Pair((x, y), Exact())
    static member OfNamedSame (x: 'M * 'T, y: 'M * 'T) = Sink.Pair((x, y), Exact())
    static member inline OfNamedInline (x: 'M * 'T, y: 'M * 'U) = Sink.Pair((x, y), Exact())
`,
  });

  it.each([
    ['viaDifferent', ['Two@6']],
    ['viaSame', ['Two@5']],
    ['viaNamed', ['Two@6']],
    ['viaNamedSame', ['Two@5']],
    ['viaListsOfDifferent', ['Listed@10']],
    ['viaListsOfSame', ['Listed@9']],
    ['viaPairsOfDifferent', ['Pair@8']],
    ['viaPairsOfSame', ['Pair@7']],
    ['OfNamed', ['Pair@8']],
    ['OfNamedSame', ['Pair@7']],
    ['OfNamedInline', ['Pair@8']],
  ])('%s', (name, taken) => {
    expect(calls('Lib/Use.fs', name).filter((to) => /^(Two|Pair|Listed)@/.test(to))).toEqual(taken);
  });
});

describe('F# overloads that require a static member of one of the types they take', () => {
  // Such a method takes the call only where one of those types has the member: the compiler makes none up but an operator or a function of numbers.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Default2 = class end
type Default1 = class inherit Default2 end
type Joined = { Text: string } with
    static member Join (a: Joined, b: Joined) = { Text = a.Text + b.Text }
type Above() =
    static member Join (a: Above, b: Above) = a
type Below() = inherit Above()
type Plain() = class end
type Wide() =
    static member Join (a: 'x, b: Wide) = b
type Shape = Round | Square
type Pick =
    inherit Default1
    static member inline Of (x: ^a, y: ^b, _m: Default1) = ((^a or ^b): (static member Join: _ * _ -> _) x, y)
    static member        Of (x: 'a, y: 'b, _m: Default2) = x
let pick = Unchecked.defaultof<Pick>
let ofJoined (a: Joined) = Pick.Of (a, a, pick)
let ofAbove (a: Above) = Pick.Of (a, a, pick)
let ofBelow (a: Below) = Pick.Of (a, a, pick)
let ofPlain (a: Plain) = Pick.Of (a, a, pick)
let ofPlainAndWide (a: Plain) (b: Wide) = Pick.Of (a, b, pick)
let ofWideAndPlain (a: Wide) (b: Plain) = Pick.Of (b, a, pick)
let ofTuples (a: int * string) = Pick.Of (a, a, pick)
let ofLists (a: int list) = Pick.Of (a, a, pick)
let ofOptions (a: int option) = Pick.Of (a, a, pick)
let ofInts (a: int) = Pick.Of (a, a, pick)
let ofStrings (a: string) = Pick.Of (a, a, pick)
let ofArrays (a: int[]) = Pick.Of (a, a, pick)
let ofFunctions (a: int -> int) = Pick.Of (a, a, pick)
let ofUnions (a: Shape) = Pick.Of (a, a, pick)
let ofIntAndJoined (a: int) (b: Joined) = Pick.Of (b, b, pick), Pick.Of (a, a, pick)
let inline ofRequired (a: ^t when ^t: (static member Join: ^t * ^t -> ^t)) = Pick.Of (a, a, pick)
let ofDeclared<'t> (a: 't) = Pick.Of (a, a, pick)
`,
  });

  it.each([
    ['ofJoined', ['Of@15']],
    ['ofAbove', ['Of@15']],
    ['ofBelow', ['Of@15']],
    ['ofPlain', ['Of@16']],
    ['ofPlainAndWide', ['Of@15']],
    ['ofWideAndPlain', ['Of@15']],
    ['ofTuples', ['Of@16']],
    ['ofLists', ['Of@16']],
    ['ofOptions', ['Of@16']],
    ['ofInts', ['Of@16']],
    ['ofStrings', ['Of@15']],
    ['ofArrays', ['Of@16']],
    ['ofFunctions', ['Of@16']],
    ['ofUnions', ['Of@16']],
    ['ofIntAndJoined', ['Of@15', 'Of@16']],
    ['ofRequired', ['Of@15']],
    ['ofDeclared', ['Of@16']],
  ])('%s', (name, taken) => {
    expect(calls('Lib/Use.fs', name).filter((to) => /^(Of)@/.test(to))).toEqual(taken);
  });
});

describe('F# overloads given a value with its type written after it', () => {
  // A type written after a value binds looser than a prefix operator: `-a :> obj` is `(-a) :> obj`.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
#nowarn "9"
#nowarn "51"
open Microsoft.FSharp.NativeInterop
type Bytes =
    static member Get (value: int, little: bool) = 1
    static member Get (value: int64, little: bool) = 2
    static member Get (value: float, little: bool) = 3
type Kind =
    static member Of (x: int) = 1
    static member Of (x: obj) = 2
    static member Of (x: float) = 3
    static member Of (x: bool) = 4
let readThroughPointer (value: float32) little = (let mutable held = value in Bytes.Get ((&&held |> NativePtr.toNativeInt |> NativePtr.ofNativeInt |> NativePtr.read : int), little))
let negatedAsObject (a: int) = Kind.Of (-a :> obj)
let negatedAsFloat (a: float) = Kind.Of (-a : float)
let sumAsObject (a: int) = Kind.Of (a + -a :> obj)
let testedAfterSum (a: obj) = Kind.Of (a :? int)
let comparedAfterCast (a: int) (b: obj) = Kind.Of (-a :> obj = b)
let pipedAfterCast (a: int) = Kind.Of (-a :> obj |> string |> int)
`,
  });

  it.each([
    ['readThroughPointer', ['Get@6']],
    ['negatedAsObject', ['Of@11']],
    ['negatedAsFloat', ['Of@12']],
    ['sumAsObject', ['Of@11']],
    ['testedAfterSum', ['Of@13']],
    ['comparedAfterCast', ['Of@13']],
    ['pipedAfterCast', ['Of@10']],
  ])('%s', (name, taken) => {
    expect(calls('Lib/Use.fs', name).filter((to) => /^(Get|Of)@/.test(to))).toEqual(taken);
  });
});

describe('F# overloads given an argument written tight against an operator, or after a unit', () => {
  // `name -a` passes `-a` to `name`, and `made a ()` passes `made` two arguments: a blank before an operator and none after makes it a prefix, and only a unit written tight binds to the name before it.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: int -> string) = 3
    static member Of(x: unit -> string) = 4

let name (x: int) : string = string x
let pair (x: int) (y: int) : string = string (x + y)
let made (x: int) () : string = string x
let later (x: int) : unit -> string = fun () -> string x

let negated (a: int) = Pick.Of(name -a)
let negatedThenMore (a: int) (b: int) = Pick.Of(pair -a b)
let signed (a: int) = Pick.Of(name +a)
let subtracted (a: int) (b: int) = Pick.Of(a - b)
let subtractedTight (a: int) (b: int) = Pick.Of(a-b)
let negatedMember (a: string) = Pick.Of(name -a.Length)
let withUnit (a: int) = Pick.Of(made a ())
let withoutUnit (a: int) = Pick.Of(made a)
let unitAfterOperator (a: int) = Pick.Of("x" + made a ())
let appliedTwice (a: int) = Pick.Of(later a ())
let handedOn (a: int) = Pick.Of(later a)
`,
  });

  it.each([
    ['negated', ['Of@5']],
    ['negatedThenMore', ['Of@5']],
    ['signed', ['Of@5']],
    ['subtracted', ['Of@4']],
    ['subtractedTight', ['Of@4']],
    ['negatedMember', ['Of@5']],
    ['withUnit', ['Of@5']],
    ['withoutUnit', ['Of@7']],
    ['unitAfterOperator', ['Of@5']],
    ['appliedTwice', ['Of@5']],
    ['handedOn', ['Of@7']],
  ])('%s', (name, taken) => {
    expect(calls('Lib/Use.fs', name).filter((to) => /^(Of)@/.test(to))).toEqual(taken);
  });
});

describe('F# overloads handed on as a value where nothing tells what they are given', () => {
  // Methods not called are chosen among there and then, as taking one argument of a type yet to be settled: the one that leaves no parameter out is preferred.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use

type Sized() =
    member _.Size = 1
type Bare() = class end
type Measure =
    static member inline Of(x: ^a when ^a: (member Size: int)) = 1
    static member Of(x: obj, ?more: int) = 2
type Opt =
    static member Make(x: int, ?y: int) = x
    static member Make(x: string) = 0
type Kind =
    static member Is(f: int -> int) = 1
    static member Is(f: string -> int) = 2

let sized (v: Sized) = Measure.Of v
let bare (v: Bare) = Measure.Of v
let text (v: string) = Measure.Of v
let list (v: int list) = Measure.Of v
let asValueOfText (xs: string list) = List.map Opt.Make xs
let handed () = Kind.Is Opt.Make
let piped (x: int) = x |> Opt.Make
`,
  });

  it.each([
    ['sized', ['Of@7']],
    ['bare', ['Of@8']],
    ['text', ['Of@8']],
    ['list', ['Of@8']],
    ['asValueOfText', ['Make@11']],
    ['handed', ['Is@14', 'Make@11']],
    ['piped', ['Make@10']],
  ])('%s', (name, taken) => {
    const linked = [...calls('Lib/Use.fs', name), ...calls('Lib/Use.fs', name, 'references')];
    expect(linked.filter((to) => /^(Of|Make|Is)@/.test(to)).sort()).toEqual(taken);
  });
});

describe('F# overloads handed on as a value, by how many arguments and of which type they are given', () => {
  // A tuple given is as many arguments as a method takes, and one argument where none takes as many.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use

type Arity =
    static member Two(a: int) = "one"
    static member Two(a: int, b: int) = "two"
type Pair =
    static member Sum(a: int, b: int) = a + b
type Text =
    static member Of(x: int) = "int"
    static member Of(x: obj) = "obj"
    static member Of(x: string, ?pad: int) = x
type Box(v: int) =
    member _.Add(x: int) = v + x
    member _.Add(x: string) = v + x.Length
type Take =
    static member It(f: int -> string) = 1
    static member It(f: int * int -> string) = 2
    static member It(f: obj -> string) = 3

let bound = Arity.Two
let boundPair = Pair.Sum
let mapped (xs: int list) = xs |> List.map Arity.Two
let mappedPairs (xs: (int * int) list) = xs |> List.map Arity.Two
let mappedBefore (xs: (int * int) list) = List.map Pair.Sum xs
let unknownText = Text.Of
let textOfInts (xs: int list) = xs |> List.map Text.Of
let textOfStrings (xs: string list) = xs |> List.map Text.Of
let onValueOfText (b: Box) = [ "a" ] |> List.map b.Add
let taken () = Take.It Arity.Two
let composed = Arity.Two >> Text.Of
let applied = Text.Of 1
let stored : string -> string = Text.Of
`,
  });

  it.each([
    ['bound', ['Two@4']],
    ['boundPair', ['Sum@7']],
    ['mapped', ['Two@4']],
    ['mappedPairs', ['Two@5']],
    ['mappedBefore', ['Sum@7']],
    ['unknownText', ['Of@9']],
    ['textOfInts', ['Of@9']],
    ['textOfStrings', ['Of@11']],
    ['onValueOfText', ['Add@14']],
    ['taken', ['It@16', 'Two@4']],
    ['composed', ['Of@11', 'Two@4']],
    ['applied', ['Of@9']],
    ['stored', ['Of@11']],
  ])('%s', (name, taken) => {
    const linked = [...calls('Lib/Use.fs', name), ...calls('Lib/Use.fs', name, 'references')];
    expect(linked.filter((to) => /^(Two|Sum|Of|Add|It)@/.test(to)).sort()).toEqual(taken);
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
    // The module's `s` is an int; each of these is a string, which the overload for one takes.
    for (const name of ['inList', 'inArray', 'inSeq', 'overStruct']) {
      expect(calls('App.fs', name).filter((c) => c.startsWith('M@'))).toEqual(['M@4']);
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

describe('F# names read in the builds that have what they name', () => {
  // The compiler, with neither symbol defined, takes line 4 for `whenUnset`, `otherwise` and `always`.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs', 'Later.fs']),
    'Lib/Use.fs': `module Use
module Held =
    type Counter =
        static member Next () = 2
open Held
#if FABLE
type Counter =
    static member Next () = 1
#endif
#if !FABLE
let whenUnset () = Counter.Next ()
#endif
#if FABLE
let whenSet () = Counter.Next ()
#else
let otherwise () = Counter.Next ()
#endif
let always () = Counter.Next ()
#if FABLE && FAST
let whenBoth () = Counter.Next ()
#endif
#if FAST || !FABLE
let whenEither () = Counter.Next ()
#endif
#if !(FABLE || FAST) // neither
let whenNeither () = Counter.Next ()
#endif
`,
    'Lib/Later.fs': `module Later
open Use
open Use.Held
#if !FABLE
let elsewhere () = Counter.Next ()
#endif
`,
  });

  it('are not what a build without the name declares', () => {
    expect(calls('Lib/Use.fs', 'whenUnset')).toEqual(['Next@4']);
    expect(calls('Lib/Use.fs', 'otherwise')).toEqual(['Next@4']);
    expect(calls('Lib/Use.fs', 'whenNeither')).toEqual(['Next@4']);
    expect(calls('Lib/Later.fs', 'elsewhere')).toEqual(['Next@4']);
  });

  it('are the last declared in the builds that have it', () => {
    expect(calls('Lib/Use.fs', 'whenSet')).toEqual(['Next@8']);
    expect(calls('Lib/Use.fs', 'whenBoth')).toEqual(['Next@8']);
  });

  it('are each of what the builds they are read in declare', () => {
    expect(calls('Lib/Use.fs', 'always')).toEqual(['Next@4 one of 2', 'Next@8 one of 2']);
    expect(calls('Lib/Use.fs', 'whenEither')).toEqual(['Next@4 one of 2', 'Next@8 one of 2']);
  });
});

describe('F# names two `#if`s declare, each in the builds the other may leave out', () => {
  // The compiler, with neither symbol defined, takes the function of line 11.
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Use.fs']),
    'Lib/Use.fs': `module Use
type Tree =
    | Empty
#if ONE
    | One of int
#endif
module Tree =
#if CHECKED
    let check (t: Tree) = true
#else
    let inline One (x: int) = Empty
#endif
    let add k = One(k)
`,
  }, ({ kind, startLine }) => `${kind}@${startLine}`);

  it('are each what the name means in some build', () => {
    expect(calls('Lib/Use.fs', 'add')).toEqual(['enum_member@5', 'function@11']);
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

describe('F# overloads chosen by the types inferred for the arguments', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Conv
open System

type Money(amount: decimal) =
    member _.Amount = amount
    static member op_Implicit(m: Money) : decimal = m.Amount

type Sink =
    static member Wide(x: int64) = 1
    static member Wide(x: string) = 2
    static member Maybe(x: Nullable<int>) = 1
    static member Maybe(x: string) = 2
    static member Cash(x: decimal) = 1
    static member Cash(x: string) = 2
    static member Cmp(x: int64) = 1
    static member Cmp(x: IComparable) = 2

let count = 1
let cash = Money 2m

let widened () = Sink.Wide count
let nullable () = Sink.Maybe count
let implicitly () = Sink.Cash cash
let either () = Sink.Cmp count
`,
  });

  it('takes an int for the wider number and for the Nullable F# converts it to', () => {
    expect(calls('App.fs', 'widened')).toEqual(['Wide@9']);
    expect(calls('App.fs', 'nullable')).toEqual(['Maybe@11']);
  });

  it('converts by the op_Implicit a type declares, and takes a conversion F# makes before an interface the argument implements', () => {
    expect(calls('App.fs', 'implicitly')).toEqual(['Cash@13']);
    expect(calls('App.fs', 'either')).toEqual(['Cmp@15']);
  });
});

describe('F# overloads given a type whose base is not read', () => {
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Unread

type Mine() =
    inherit External.Base()

type Pipe =
    static member Take(x: System.IO.Stream) = 1
    static member Take(x: System.Text.StringBuilder) = 2

let mine = Mine()
let builder = System.Text.StringBuilder()

let unread () = Pipe.Take mine
let read () = Pipe.Take builder
`,
  });

  it('are all kept: what it inherits may be any of the types taken', () => {
    expect(calls('App.fs', 'unread')).toEqual(['Take@7 one of 2', 'Take@8 one of 2']);
    expect(calls('App.fs', 'read')).toEqual(['Take@8']);
  });
});

describe('F# overloads given what an index reads or a slice cuts', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Slices

type Sheet(cells: int[]) =
    member _.Item with get (i: int) = cells.[i]
    member _.GetSlice(from: int option, upTo: int option) = "slice"

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: int[]) = 3
    static member Of(x: int list) = 4
    static member Of(x: char) = 5

let item (xs: int[]) = Pick.Of(xs.[0])
let cut (xs: int[]) = Pick.Of(xs.[1..2])
let cutList (xs: int list) = Pick.Of(xs.[1..])
let cutString (s: string) = Pick.Of(s.[..2])
let letter (s: string) = Pick.Of(s.[0])
let ownItem (sheet: Sheet) = Pick.Of(sheet.[0])
let ownCut (sheet: Sheet) = Pick.Of(sheet.[1..2])
let row (m: int[,]) = Pick.Of(m.[0, *])
let cell (m: int[,]) = Pick.Of(m.[0, 1])
let last (xs: int[]) = Pick.Of(xs.[^0])
let tail (xs: int[]) = Pick.Of(xs.[1..^0])
let lastLetter (s: string) = Pick.Of(s[^0])
`,
  });

  it('takes one item of an array, and the array, the list or the string a range cuts out of one', () => {
    expect(calls('App.fs', 'item')).toEqual(['Of@8']);
    expect(calls('App.fs', 'cut')).toEqual(['Of@10']);
    expect(calls('App.fs', 'cutList')).toEqual(['Of@11']);
    expect(calls('App.fs', 'cutString')).toEqual(['Of@9']);
    expect(calls('App.fs', 'letter')).toEqual(['Of@12']);
  });

  it('reads an index by the Item of a type of the project and a range by its GetSlice', () => {
    expect(calls('App.fs', 'ownItem')).toEqual(['Of@8']);
    expect(calls('App.fs', 'ownItem', 'references')).toContain('Item@4');
    expect(calls('App.fs', 'ownCut')).toEqual(['Of@9']);
    expect(calls('App.fs', 'ownCut', 'references')).toContain('GetSlice@5');
    expect(calls('App.fs', 'ownCut', 'references')).not.toContain('Item@4');
  });

  it('takes the row a range cuts out of a table, and one cell of it', () => {
    expect(calls('App.fs', 'row')).toEqual(['Of@10']);
    expect(calls('App.fs', 'cell')).toEqual(['Of@8']);
  });

  it('counts an index from the end as it counts one from the start', () => {
    expect(calls('App.fs', 'last')).toEqual(['Of@8']);
    expect(calls('App.fs', 'tail')).toEqual(['Of@10']);
    expect(calls('App.fs', 'lastLetter')).toEqual(['Of@12']);
  });
});

describe('F# overloads given a record written without a type of its own', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Records

type Pick =
    static member Of(x: {| Name: string |}) = 1
    static member Of(x: {| Name: string; Age: int |}) = 2
    static member Of(x: string) = 3
    static member Of(x: int) = 4

let one () = Pick.Of({| Name = "a" |})
let two () = Pick.Of({| Name = "a"; Age = 1 |})
let field () = Pick.Of({| Name = "a"; Age = 1 |}.Age)
let copied () = Pick.Of({| {| Name = "a" |} with Age = 1 |})
let annotated (r: {| Name: string; Age: int |}) = Pick.Of(r.Name)
let reordered () = Pick.Of({| Age = 1; Name = "a" |})
let passed (r: {| Name: string |}) = Pick.Of r
`,
  });

  it('are told apart by the fields the record has, in whatever order they are written', () => {
    expect(calls('App.fs', 'one')).toEqual(['Of@4']);
    expect(calls('App.fs', 'two')).toEqual(['Of@5']);
    expect(calls('App.fs', 'reordered')).toEqual(['Of@5']);
    expect(calls('App.fs', 'passed')).toEqual(['Of@4']);
  });

  it('take the fields a copy adds to the ones it copies', () => {
    expect(calls('App.fs', 'copied')).toEqual(['Of@5']);
  });

  it('take a field of one by the type the record gives it', () => {
    expect(calls('App.fs', 'field')).toEqual(['Of@7']);
    expect(calls('App.fs', 'annotated')).toEqual(['Of@6']);
  });
});

describe('F# arguments written in parentheses of their own', () => {
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module App
let ready = 1
type Flags() =
    member _.Set(ready: bool) = 4
    member _.Set(ready: int) = 5
let named (f: Flags) = f.Set(ready = true)
let compared (f: Flags) = f.Set((ready = 1))
let comparedApart (f: Flags) = f.Set ((ready = 1))
`,
  });

  it('reads `(name = value)` as a comparison of the value `name`, and `name = value` as the parameter it fills', () => {
    expect(calls('App.fs', 'named')).toEqual(['Set@4']);
    expect(calls('App.fs', 'named', 'references')).not.toContain('ready@2');
    for (const compared of ['compared', 'comparedApart']) {
      expect(calls('App.fs', compared)).toEqual(['Set@4']);
      expect(calls('App.fs', compared, 'references')).toContain('ready@2');
    }
  });
});

describe('F# overloads given what a format string makes', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Formats

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: unit) = 3

let formatted (x: int) = Pick.Of(sprintf "%d" x)
let plain () = Pick.Of(sprintf "plain")
let printed (x: int) = Pick.Of(printfn "%d and %s" x "y")
let piped (x: int) = Pick.Of(x |> sprintf "%d")
let starred (x: int) = Pick.Of(sprintf "%*d" 5 x)
let escaped (x: int) = Pick.Of(sprintf "%d%%" x)
let partial () = Pick.Of((sprintf "%d %s" 1) "a")
`,
  });

  it('take a string once each place of the format is given its value', () => {
    expect(calls('App.fs', 'formatted')).toEqual(['Of@5']);
    expect(calls('App.fs', 'plain')).toEqual(['Of@5']);
    expect(calls('App.fs', 'piped')).toEqual(['Of@5']);
    expect(calls('App.fs', 'partial')).toEqual(['Of@5']);
  });

  it('count a width given as an argument, and no place for a percent sign written twice', () => {
    expect(calls('App.fs', 'starred')).toEqual(['Of@5']);
    expect(calls('App.fs', 'escaped')).toEqual(['Of@5']);
  });

  it('take a unit from what prints', () => {
    expect(calls('App.fs', 'printed')).toEqual(['Of@6']);
  });
});

describe('F# overloads given numbers with units of measure', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Units

[<Measure>] type cm
[<Measure>] type sec
[<Measure>] type gram
[<Measure>] type dyn = gram cm / sec^2

type Pick =
    static member Of(x: float) = 1
    static member Of(x: float32<cm/sec>) = 2
    static member Of(x: decimal<gram>) = 3
    static member Of(x: string) = 4
    static member Of(x: obj) = 5

let plain () = Pick.Of(2.0)
let measured () = Pick.Of(2.0<cm>)
let cancelled (x: float<cm>) (y: float<cm>) = Pick.Of(x / y)
let speed (d: float32<cm>) (t: float32<sec>) = Pick.Of(d / t)
let slashed (d: float32<cm>) = Pick.Of(d * 2.0f</sec>)
let weight (w: decimal<gram>) = Pick.Of(w + 1.0m<gram>)
let force (f: float<dyn>) (m: float<gram>) (a: float<cm/sec^2>) = Pick.Of(f / (m * a))
let juxtaposed (x: float<gram cm>) (y: float<cm gram>) = Pick.Of(x / y)
let rooted (a: float<cm^2>) = Pick.Of(sqrt a / 1.0<cm>)
let generic (x: float<'u>) (y: float<'u>) = Pick.Of(x / y)
let kept (x: float<'u>) = Pick.Of x
let inferred x = Pick.Of(x * 1.0<cm>)
let erased (x: float<cm>) = Pick.Of(float x)
`,
  });

  it('take a number with a unit for no number without one', () => {
    expect(calls('App.fs', 'plain')).toEqual(['Of@9']);
    expect(calls('App.fs', 'measured')).toEqual(['Of@13']);
    expect(calls('App.fs', 'erased')).toEqual(['Of@9']);
  });

  it('multiply and divide the units as the numbers are', () => {
    expect(calls('App.fs', 'cancelled')).toEqual(['Of@9']);
    expect(calls('App.fs', 'speed')).toEqual(['Of@10']);
    expect(calls('App.fs', 'weight')).toEqual(['Of@11']);
    expect(calls('App.fs', 'rooted')).toEqual(['Of@9']);
  });

  it('read a unit that only divides, one named for others, and units written side by side in either order', () => {
    expect(calls('App.fs', 'slashed')).toEqual(['Of@10']);
    expect(calls('App.fs', 'force')).toEqual(['Of@9']);
    expect(calls('App.fs', 'juxtaposed')).toEqual(['Of@9']);
  });

  it('cancel a unit a function leaves to its callers, and keep one it does not', () => {
    expect(calls('App.fs', 'generic')).toEqual(['Of@9']);
    expect(calls('App.fs', 'kept')).toEqual(['Of@13']);
  });

  it('give a value no type is written for the unit the method it is passed to takes', () => {
    expect(calls('App.fs', 'inferred')).toEqual(['Of@9']);
  });

  it('link each unit a unit is named for', () => {
    expect(calls('App.fs', 'dyn', 'references')).toEqual(['cm@3', 'gram@5', 'sec@4']);
    expect(calls('App.fs', 'juxtaposed', 'references')).toEqual(['Pick@8', 'cm@3', 'cm@3', 'gram@5', 'gram@5']);
  });
});

describe('F# overloads given `null`', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Nulls
type Point = { X: int }
[<AllowNullLiteral>]
type Handle() = class end
type Pick =
    static member Of(x: string) = 1
    static member Of(x: int) = 2
    static member Rec(x: Point) = 1
    static member Rec(x: string) = 2
    static member Cls(x: Handle) = 1
    static member Cls(x: int) = 2
    static member Two(x: string, y: int) = 1
    static member Two(x: int, y: string) = 2
    static member Opt(x: int option) = 1
    static member Opt(x: string) = 2
let number () = Pick.Of(null)
let record () = Pick.Rec(null)
let marked () = Pick.Cls(null)
let first () = Pick.Two(null, 1)
let branch () = Pick.Of(if true then null else "a")
let option () = Pick.Opt(null)
`,
  });

  it('take it for a type that has null as a value, and not for a number', () => {
    expect(calls('App.fs', 'number')).toEqual(['Of@6']);
    expect(calls('App.fs', 'first')).toEqual(['Two@12']);
    expect(calls('App.fs', 'branch')).toEqual(['Of@6']);
  });

  it('take it for no record and no option, and for a class that is marked to have it', () => {
    expect(calls('App.fs', 'record')).toEqual(['Rec@9']);
    expect(calls('App.fs', 'option')).toEqual(['Opt@15']);
    expect(calls('App.fs', 'marked')).toEqual(['Cls@10']);
  });
});

describe('F# overloads a type inherits beside its own', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Hierarchy
type Base() =
    member _.H(x: int) = 1
    member _.H(x: string) = 2
    member _.H(x: obj) = 3
type Derived() =
    inherit Base()
    member _.H(x: int64) = 4
type Derived2() =
    inherit Derived()
    member _.H(x: obj) = 5
type Pick =
    static member Of(x: int) = 1
    static member Of(x: obj) = 2
let boxed () = Pick.Of(box 1)
let nearest () = Derived2().H(box 1)
let farthest () = Derived2().H(1)
let farthestToo () = Derived2().H("s")
let between () = Derived2().H(1L)
let inherited () = Derived().H(box 1)
let own () = Base().H(box 1)
let annotated (o: obj) = Derived2().H(o)
`,
  });

  it('are all there to be called, each by the argument it takes', () => {
    expect(calls('App.fs', 'farthest')).toEqual(['H@3']);
    expect(calls('App.fs', 'farthestToo')).toEqual(['H@4']);
    expect(calls('App.fs', 'between')).toEqual(['H@8']);
    expect(calls('App.fs', 'inherited')).toEqual(['H@5']);
    expect(calls('App.fs', 'own')).toEqual(['H@5']);
  });

  it('are hidden by one of the nearer type that takes the same', () => {
    expect(calls('App.fs', 'nearest')).toEqual(['H@11']);
    expect(calls('App.fs', 'annotated')).toEqual(['H@11']);
    expect(calls('App.fs', 'boxed')).toEqual(['Of@14']);
  });
});

describe('F# overloads given a number written with an exponent', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Exponents
type Pick =
    static member Of(x: int) = 1
    static member Of(x: float) = 2
    static member Of(x: float32) = 3
    static member Of(x: decimal) = 4
let plain () = Pick.Of(1e3)
let single () = Pick.Of(1e3f)
let money () = Pick.Of(1e3m)
let fraction () = Pick.Of(2.5E10)
let moneyFraction () = Pick.Of(1.0e3M)
let small () = Pick.Of(1e-3f)
let negative () = Pick.Of(-1e3)
`,
  });

  it('take it for the number its suffix says, and for a float without one', () => {
    expect(calls('App.fs', 'plain')).toEqual(['Of@4']);
    expect(calls('App.fs', 'fraction')).toEqual(['Of@4']);
    expect(calls('App.fs', 'negative')).toEqual(['Of@4']);
    expect(calls('App.fs', 'single')).toEqual(['Of@5']);
    expect(calls('App.fs', 'small')).toEqual(['Of@5']);
    expect(calls('App.fs', 'money')).toEqual(['Of@6']);
    expect(calls('App.fs', 'moneyFraction')).toEqual(['Of@6']);
  });
});

describe('F# overloads given a value built by the name of a type that takes type arguments', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Builds
open System
open System.Collections.Generic
type Pick =
    static member Of(x: Nullable<int>) = 1
    static member Of(x: string) = 2
    static member Pair(x: KeyValuePair<int, string>) = 1
    static member Pair(x: string) = 2
let opened () = Pick.Of(Nullable 1)
let qualified () = Pick.Of(System.Nullable 1)
let pair () = Pick.Pair(KeyValuePair(1, "a"))
`,
  });

  it('take it for that type, and not for the class of the same name that nothing builds', () => {
    expect(calls('App.fs', 'opened')).toEqual(['Of@5']);
    expect(calls('App.fs', 'qualified')).toEqual(['Of@5']);
    expect(calls('App.fs', 'pair')).toEqual(['Pair@7']);
  });
});

describe('F# overloads given `()` written as a value', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module UnitValue

type Sink() =
    member _.Send() = 1
    member _.Send(x: obj) = 2
    member _.Keep(x: unit) = 1
    member _.Keep(x: int) = 2
    member _.Any() = 1
    member _.Any(x: 'a) = 2

let send0 (s: Sink) = s.Send()
let send1 (s: Sink) = s.Send(())
let send2 (s: Sink) (u: unit) = s.Send(u)
let send3 (s: Sink) = s.Send (())
let keep1 (s: Sink) = s.Keep(())
let any0 (s: Sink) = s.Any()
let any1 (s: Sink) = s.Any(())
`,
  });

  it('a call written with empty parentheses passes nothing', () => {
    expect(calls('App.fs', 'send0')).toEqual(['Send@4']);
    expect(calls('App.fs', 'any0')).toEqual(['Any@8']);
  });

  it('the unit value, in parentheses of its own or by a name, is one argument', () => {
    expect(calls('App.fs', 'send1')).toEqual(['Send@5']);
    expect(calls('App.fs', 'send2')).toEqual(['Send@5']);
    expect(calls('App.fs', 'send3')).toEqual(['Send@5']);
    expect(calls('App.fs', 'keep1')).toEqual(['Keep@6']);
    expect(calls('App.fs', 'any1')).toEqual(['Any@9']);
  });
});

describe('F# members a nearer type hides, static or not', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Nearer

type Animal() =
    static member Make() = 1
    member _.Feed() = 2

type Dog() =
    inherit Animal()
    member _.Make() = 3
    static member Feed() = 4

type Puppy() =
    inherit Dog()

module Extra =
    type Animal with
        static member Make() = 5
    type Dog with
        member _.Feed() = 6

open Extra

let make1 () = Puppy.Make()
let feed1 (p: Puppy) = p.Feed()
let make2 () = Animal.Make()
let feed2 (a: Animal) = a.Feed()
let make3 (d: Dog) = d.Make()
let feed3 () = Dog.Feed()
`,
  });

  it('a nearer member of the same signature hides the inherited one, and an extension of the base is still there', () => {
    expect(calls('App.fs', 'make1')).toEqual(['Make@17']);
    expect(calls('App.fs', 'feed1')).toEqual(['Feed@19']);
  });

  it('the own member of a type comes before an extension of the same signature', () => {
    expect(calls('App.fs', 'make2')).toEqual(['Make@4']);
    expect(calls('App.fs', 'feed2')).toEqual(['Feed@5']);
    expect(calls('App.fs', 'make3')).toEqual(['Make@9']);
    expect(calls('App.fs', 'feed3')).toEqual(['Feed@10']);
  });
});

describe('F# overloads given arguments by the names an abstract member declares', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module Slot

[<AbstractClass>]
type Shape() =
    abstract Scale: factor: int -> int
    default _.Scale(by: int) = 1
    member _.Scale(factor: string) = 2
    abstract Move: dx: int * dy: string -> int
    default _.Move(a: int, b: string) = 1
    member _.Move(dx: string, dy: int) = 2

type Square() =
    inherit Shape()
    override _.Move(m: int, n: string) = 3

let scale1 (s: Shape) = s.Scale(factor = 1)
let scale2 (s: Shape) = s.Scale(factor = "a")
let move1 (s: Shape) = s.Move(dx = 1, dy = "s")
let move2 (q: Square) = q.Move(dx = 1, dy = "s")
let move3 (q: Square) = q.Move(dy = "s", dx = 1)
let move4 (q: Square) = q.Move(dy = 1, dx = "s")
`,
  });

  it('what implements the member is called by the names of the abstract member', () => {
    expect(calls('App.fs', 'scale1')).toEqual(['Scale@6']);
    expect(calls('App.fs', 'move1')).toEqual(['Move@9']);
    expect(calls('App.fs', 'move2')).toEqual(['Move@14']);
    expect(calls('App.fs', 'move3')).toEqual(['Move@14']);
  });

  it('and an overload that has the names for other types is told by the types', () => {
    expect(calls('App.fs', 'scale2')).toEqual(['Scale@7']);
    expect(calls('App.fs', 'move4')).toEqual(['Move@10']);
  });
});

describe('F# overloads whose parameter is a type parameter of the type', () => {
  // The method each call reaches is the one the F# compiler reports (FSharpChecker, SDK 10) for the same file.
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module OwnParameter

open System.Runtime.InteropServices

type Box<'T>() =
    member _.Put(x: 'T) = 1
    member _.Out(x: int, [<Out>] y: byref<int>) = 2
    member _.Out(x: 'T) = 3
    member _.Opt(x: int, ?y: int) = 4
    member _.Opt(x: 'T) = 5

module More =
    type Box<'T> with
        member _.Put(x: int) = 6

open More

let put1 (b: Box<int>) = b.Put(1)
let put2 (b: Box<string>) = b.Put(1)
let put3 (b: Box<string>) = b.Put("a")
let out1 (b: Box<int>) = b.Out(1)
let out2 (b: Box<string>) = b.Out(1)
let opt1 (b: Box<int>) = b.Opt(1)
let opt2 (b: Box<string>) = b.Opt(1)
`,
  });

  it('it is what the type of the value gives for it: the own method of the type before an extension', () => {
    expect(calls('App.fs', 'put1')).toEqual(['Put@6']);
    expect(calls('App.fs', 'put2')).toEqual(['Put@14']);
    expect(calls('App.fs', 'put3')).toEqual(['Put@6']);
  });

  it('and before a method that leaves an `[<Out>]` or an optional parameter out', () => {
    expect(calls('App.fs', 'out1')).toEqual(['Out@8']);
    expect(calls('App.fs', 'out2')).toEqual(['Out@7']);
    expect(calls('App.fs', 'opt1')).toEqual(['Opt@10']);
    expect(calls('App.fs', 'opt2')).toEqual(['Opt@9']);
  });
});

describe('F# calls on a value whose type only the code around it tells', () => {
  const calls = indexed({
    'Cs/Cs.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
    'Cs/Base.cs': `namespace Lib;
public class Base {
    protected string Go(int x) => "3";
    public string Go(object x) => "4";
}
`,
    'App.fsproj': project(['Heir.fs', 'Rows.fs', 'Doc.fs', 'Text.fs'], ['Cs/Cs.csproj']),
    'Heir.fs': `module Heir
open Lib

type Heir() =
    inherit Base()
    member this.Made() = { new System.Object() with override _.ToString() = this.Go(1) }
`,
    'Rows.fs': `module Rows
type Rows(rows: seq<int>, headers) =
    member _.All = rows
    member _.All(from: int) = Seq.skip from rows
    member _.Headers = headers
    static member Create(text: string, keep) =
        let read = Rows(text)
        if keep then read.Cache() else read
    static member Parse(text: string) = Rows.Create(text, false).Cache()
    new(text) = Rows(Seq.empty, [| text + "" |])
    member this.Cache() = Rows(Seq.cache rows, headers)
`,
    'Doc.fs': `module Doc
type Value =
    | Text of string
    member x.Show() = "a"
type IDoc =
    abstract Value: Value
type Doc =
    { Json: Value }
    interface IDoc with
        member x.Value = x.Json
    member x.Value = x.Json
    member x.Show() = x.Value.Show()
`,
    'Text.fs': `module Text
type Save = None = 0 | Other = 1
type Value =
    | Number of int
    member x.ToString(save: Save, ?indent: int) = ""
    member x.ToString(?indent: int) = x.ToString(Save.None, ?indent = indent)
    override x.ToString() = x.ToString(Save.None)
let indented (value: Value) = value.ToString(indent = 3)
`,
  });

  it('reach a member of the type the code is written in from an object expression on the same line', () => {
    expect(calls('Heir.fs', 'ToString')).toEqual(['Go@4']);
  });

  it('read a member that is written after the one that uses it, and before the one it uses', () => {
    expect(calls('Rows.fs', 'Parse')).toEqual(['Cache@11', 'Create@6']);
  });

  it('read a member of the type itself, not the one of the name it implements an interface with', () => {
    expect(calls('Doc.fs', 'Show')).toEqual(['Show@4']);
  });

  it('take a name for a parameter, and not for a property of what a method returns that has none of the name', () => {
    expect(calls('Text.fs', 'indented')).toEqual(['ToString@6']);
  });
});

describe('F# methods added to a type of the library', () => {
  const calls = indexed({
    'App.fs': `module App
open System.Threading.Tasks

type Async with
    static member AwaitTask(t: Task) = async.Return ()
    static member AwaitTask(t: Task, times: int) = async.Return times

type System.Text.StringBuilder with
    member b.Append(one: int, two: int) = b
    member b.Append(one: int) = b

let own (t: Task) = Async.AwaitTask t
let ownOfValue (t: Task<int>) = Async.AwaitTask t
let added (t: Task) = Async.AwaitTask(t, 2)
let ownOn (b: System.Text.StringBuilder) = b.Append(1)
let addedOn (b: System.Text.StringBuilder) = b.Append(1, 2)
`,
  });

  it('are called where none of the methods the type has takes the same', () => {
    expect(calls('App.fs', 'added')).toEqual(['AwaitTask@6']);
    expect(calls('App.fs', 'addedOn')).toEqual(['Append@9']);
  });

  it('are not where one does: F# prefers a method of the type itself to one added to it', () => {
    expect(['own', 'ownOfValue', 'ownOn'].map((name) => calls('App.fs', name))).toEqual([[], [], []]);
  });
});

describe('F# calls of C# methods that take pointers', () => {
  const calls = indexed({
    'Cs/Cs.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
    'Cs/Raw.cs': `namespace Lib;
public static unsafe class Raw {
    public static bool Equals(uint* one, uint* two, int length) => true;
    public static int At(void* p, string s) => 1;
    public static int At(uint* p, string s) => 2;
    public static int At(int* p, string s) => 3;
}
`,
    'App.fsproj': project(['App.fs'], ['Cs/Cs.csproj']),
    'App.fs': `module App
open Lib
open FSharp.NativeInterop

let equal n =
    let one = NativePtr.stackalloc n
    let two = NativePtr.stackalloc n
    NativePtr.set one 0 (uint32 0)
    Raw.Equals(one, two, n)
let ofUnsigned (p: nativeptr<uint32>) = Raw.At(p, "")
let ofSigned (p: nativeptr<int>) = Raw.At(p, "")
let ofAny (p: nativeptr<int>) = Raw.At(NativePtr.toVoidPtr p, "")
`,
  });

  it('take a `nativeptr<T>` for `T*`, and a `voidptr` for `void*`', () => {
    expect(['equal', 'ofUnsigned', 'ofSigned', 'ofAny'].map((name) => calls('App.fs', name))).toEqual([['Equals@3'], ['At@5'], ['At@6'], ['At@4']]);
  });
});

describe('F# calls on a type of a package that is not read', () => {
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module App
open Package.Tasks

type Later<'T> = CancellableTask<Option<'T>>

type Builder() =
    member _.Bind(x: int, f: int -> int) = f x
    member _.Return(x: int) = x

[<AutoOpen>]
module Low =
    type Builder with
        member inline _.Source<'Awaiter, 'R when Awaiter<'Awaiter, 'R>>(awaiter: 'Awaiter) = 1

[<AutoOpen>]
module High =
    type Builder with
        member inline _.Source(option: Option<'T>) = 2
        member inline _.Source(task: Later<'T>) = 3

let later = Builder()
let named (x: Later<int>) = later.Source x
let bound (x: Later<int>) = later { let! y = x in return y }
`,
  });

  it('leave out an extension of a module opened before one that takes the type, however the call is written', () => {
    const sources = (name: string): string[] => calls('App.fs', name).filter((call) => call.startsWith('Source'));
    expect(sources('named')).toEqual(['Source@18 one of 2', 'Source@19 one of 2']);
    expect(sources('bound')).toEqual(['Source@18 one of 2', 'Source@19 one of 2']);
  });
});

describe('a value of a type far down in what it inherits', () => {
  const BELOW = 15;
  const levels = Array.from({ length: BELOW }, (_, i) => i + 1);
  const calls = indexed({
    'Lib/Lib.fsproj': project(['Types.fs', 'Use.fs']),
    'Lib/Types.fs': `namespace Shop
type Level0() =
    member _.Next() = Level0()
    member _.Take(x: int) = x
    member _.Take(x: string) = x
${levels.map((n) => `type Level${n}() =\n    inherit Level${n - 1}()\n`).join('')}`,
    'Lib/Use.fs': `module Shop.Use
let far (value: Level${BELOW}) = value.Take "a"
`,
    'App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Lib/Lib.fsproj" /></ItemGroup></Project>\n',
    'App/Client.cs': `using Shop;
namespace App {
    public static class Client {
        public static string Far(Level${BELOW} value) => value.Take("a");
        public static string Chain(Level0 value) => value${'.Next()'.repeat(BELOW)}.Take("a");
    }
}
`,
  });

  it('has the members of all of it', () => {
    expect(calls('Lib/Use.fs', 'far')).toEqual(['Take@5']);
    expect(calls('App/Client.cs', 'Far')).toEqual(['Take@5']);
  });

  it('is what a C# chain of as many calls gives', () => {
    expect(calls('App/Client.cs', 'Chain')).toEqual(['Next@3', 'Take@5']);
  });
});

describe('the braces of an F# constructor', () => {
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module App
type Size() =
    member _.Of(x: int) = x
    member _.Of(x: string) = x

type Other = { size: Size; text: string }

type Box =
    val size: int
    val text: string
    new(n: int) = { size = n; text = "" }
    internal new(s: Size, given) =
        let doubled = s.Of 1
        if doubled > 1 then { size = given; text = string (s.Of given) } else { size = 0; text = "" }
`,
  });

  it('set the fields of its own type, wherever in its body they stand', () => {
    expect(calls('App.fs', 'new')).toEqual(['Of@3', 'Of@3']);
  });
});

describe('a method of the library called with no argument where it takes a unit', () => {
  const calls = indexed({
    'App.fsproj': project(['App.fs']),
    'App.fs': `module App
open System.Threading.Tasks
type Shown() =
    static member Show (done': bool) = 1
    static member Show (count: int) = 2
let finished (source: TaskCompletionSource<unit>) = Shown.Show(source.TrySetResult())
`,
  });

  it('gives what the method gives, as an F# method so called does', () => {
    expect(calls('App.fs', 'finished').filter((called) => called.startsWith('Show@'))).toEqual(['Show@4']);
  });
});

describe('F# members written `inline` whose types a use tells in several steps', () => {
  const calls = indexed({
    'App.fsproj': project(['Turns.fs']),
    'Turns.fs': `module Shop.Turns

type Red =
    { Red: int }

    static member Turn(x: Red) : Blue = { Blue = x.Red }
    member this.Stop() = this.Red

and Blue =
    { Blue: int }

    static member Turn(x: Blue) : Red = { Red = x.Blue }
    member this.Stop() = this.Blue

let inline turn (x: ^T) = (^T: (static member Turn: _ -> _) x)

type Start =
    | Start

    static member inline (+)(Start, x) = turn x

type Around() =
    static member inline Twice(x) = turn (Start + x)

and Uses() =
    member _.OfRed() = Around.Twice({ Red = 1 }).Stop()
    member _.OfBlue() = Around.Twice({ Blue = 1 }).Stop()
`,
  });
  const stops = (name: string): string[] => calls('Turns.fs', name).filter((called) => called.startsWith('Stop@'));

  it('tell each use its own', () => {
    expect(stops('OfRed')).toEqual(['Stop@7']);
    expect(stops('OfBlue')).toEqual(['Stop@13']);
  });
});
