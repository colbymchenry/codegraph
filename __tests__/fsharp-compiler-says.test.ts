/**
 * What an F# name means where several declarations share it, held against the
 * F# compiler. In a fixture `@@` stands for the place it is written at — the
 * file's number in thousands plus the line — so a declaration returns its own
 * place, and running the calls under `dotnet fsi` (SDK 10) prints the place of
 * the declaration each one reaches. Those printed places are the expectations
 * here.
 *
 * The two projects at the end are held against the compiler name by name:
 * `FSharpChecker.GetAllUsesOfAllSymbols` (SDK 10) gives, for every name written
 * on the lines of a declaration, the declaration it means, and the edges
 * expected of that declaration are those. A constructor is the type it builds.
 * Beside them stand the edges the compiler reports at no name: the type a
 * record expression or an object expression builds.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

type Files = Record<string, string>;

const numbered = (files: Files): Files =>
  Object.fromEntries(Object.entries(files).map(([name, text], i) => [
    name,
    text.split('\n').map((line, n) => line.replace(/@@/g, String((i + 1) * 1000 + n + 1))).join('\n'),
  ]));

/** An indexed project: the edges out of a declaration, as `kind place name`, with how many a link is one of where that is not settled. */
function indexed(fixture: Files): (file: string, name: string) => string[] {
  const files = numbered(fixture);
  const names = Object.keys(files);
  let dir = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-says-'));
    for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
    const items = names.filter((n) => n.endsWith('.fs')).map((f) => `<Compile Include="${f}" />`).join('');
    fs.writeFileSync(path.join(dir, 'App.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`);
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return (file, name) => {
    const from = cg.getNodesInFile(file).filter((n) => n.name === name);
    return cg.getOutgoingEdgesFrom(from.map((n) => n.id))
      .filter((e) => e.kind !== 'contains' && e.kind !== 'imports')
      .map((e) => {
        const to = cg.getNode(e.target)!;
        const oneOf = e.metadata?.oneOf;
        return `${e.kind} ${(names.indexOf(to.filePath) + 1) * 1000 + to.startLine} ${to.name}${oneOf === undefined ? '' : ` one of ${String(oneOf)}`}`;
      })
      .sort();
  };
}

const use = (body: string, opens: string[] = []): string => `module App.Use\nopen Depot\n${opens.map((o) => `open Depot.${o}\n`).join('')}${body}`;

describe('of two modules of one name, the later is asked first, and the earlier for what it lacks', () => {
  const links = indexed({
    'A.fs': `namespace Depot
module Crate =
    let seal (a: int) (b: int) = @@
    let weigh (a: int) = @@
[<AutoOpen>]
module Crate2 =
    module Crate =
        let seal (b: int) (a: int) = @@
module Inside =
    let f () = Crate.seal 1 2
    let g () = Crate.weigh 1
`,
    'Use.fs': use('let f () = Crate.seal 1 2\nlet g () = Crate.weigh 1\n'),
  });
  it('in the file that declares them', () => {
    expect(links('A.fs', 'f')).toEqual(['calls 1008 seal']);
    expect(links('A.fs', 'g')).toEqual(['calls 1004 weigh']);
  });
  it('in a file that opens their namespace', () => {
    expect(links('Use.fs', 'f')).toEqual(['calls 1008 seal']);
    expect(links('Use.fs', 'g')).toEqual(['calls 1004 weigh']);
  });
});

describe('of two AutoOpen modules of an opened namespace, the later shadows the earlier', () => {
  const links = indexed({
    'A.fs': `namespace Depot
[<AutoOpen>]
module P1 =
    let stamp (x: int) = @@
    let fold (x: int) = @@
[<AutoOpen>]
module P2 =
    let stamp (x: int) = @@
`,
    'Use.fs': use('let f () = stamp 1\nlet g () = fold 1\n'),
  });
  it('links the later one, and the earlier for a name the later lacks', () => {
    expect(links('Use.fs', 'f')).toEqual(['calls 1008 stamp']);
    expect(links('Use.fs', 'g')).toEqual(['calls 1005 fold']);
  });
});

describe('inside a module of a type\'s name, the name is the type', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Shelf() =
    static member push (x: int) = @@
    static member only (x: int) = @@
module Shelf =
    let push (x: int) = @@
    let inside () = Shelf.push 1
    let inside2 () = Shelf.only 1
module Outside =
    let outside () = Shelf.push 1
    let outside2 () = Shelf.only 1
`,
  });
  it('reaches the type\'s static member from inside the module', () => {
    expect(links('A.fs', 'inside')).toEqual(['calls 1003 push', 'references 1002 Shelf']);
    expect(links('A.fs', 'inside2')).toEqual(['calls 1004 only', 'references 1002 Shelf']);
  });
  it('reaches the module\'s function from outside, and the type for what the module lacks', () => {
    expect(links('A.fs', 'outside')).toEqual(['calls 1006 push']);
    expect(links('A.fs', 'outside2')).toEqual(['calls 1004 only', 'references 1002 Shelf']);
  });
});

describe('a case of an active pattern is a pattern and no value', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Cargo = Loose of int | Boxed of int
[<AutoOpen>]
module Prim =
    let Boxed (x: int) : int = @@
    let (|Loose|Boxed|) (c: Cargo) = match c with Cargo.Loose p -> Choice2Of2 p | Cargo.Boxed r -> Choice1Of2 r
module Use =
    let make () = Boxed 1
    let read (c: Cargo) = match c with Boxed r -> 1 | Loose p -> 2
`,
  });
  it('calls the function of that name in an expression', () => {
    expect(links('A.fs', 'make')).toEqual(['calls 1005 Boxed']);
  });
  it('matches the active pattern in a pattern', () => {
    expect(links('A.fs', 'read')).toEqual(['references 1002 Cargo', 'references 1006 Boxed', 'references 1006 Loose']);
  });
});

describe('a member an interface implementation declares is not the type\'s own', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type IRow =
    abstract Cell: int -> int
type Row() =
    member this.Cell (i: int) = @@
    interface IRow with
        member s.Cell (i: int) = s.Cell i
module Use =
    let direct (r: Row) = r.Cell 1
`,
  });
  it('reaches the type\'s own member, from the implementation too', () => {
    expect(links('A.fs', 'direct')).toEqual(['calls 1005 Cell', 'references 1004 Row']);
    expect(links('A.fs', 'Cell')).toContain('calls 1005 Cell');
    expect(links('A.fs', 'Cell')).not.toContain('calls 1007 Cell');
  });
});

describe('`new` names a type, whatever case of that name was opened later', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Signal<'t>() =
    member _.Fire () = @@
module Log =
    type Entry = | Signal of string | Other
module Use =
    open Log
    let made () = (new Signal<int>()).Fire ()
    let entry () = Signal "a"
`,
  });
  it('builds the type and calls its member', () => {
    expect(links('A.fs', 'made')).toEqual(['calls 1003 Fire', 'instantiates 1002 Signal']);
  });
  it('builds the case where no `new` is written', () => {
    expect(links('A.fs', 'entry')).toEqual(['calls 1005 Signal']);
  });
});

describe('a class\'s `let` is in scope in the class alone', () => {
  const links = indexed({
    'A.fs': `namespace Depot
module Calc =
    let tally (x: int) = @@
open Calc
type Bin() =
    let tally (x: int) = @@
    member _.Count () = tally 1
module Bin =
    let load (x: int) = tally x
`,
  });
  it('is what the class\'s member calls', () => {
    expect(links('A.fs', 'Count')).toEqual(['calls 1006 tally']);
  });
  it('is not what a module of the class\'s name calls', () => {
    expect(links('A.fs', 'load')).toEqual(['calls 1003 tally']);
  });
});

describe('a parameter is local wherever it is written', () => {
  const links = indexed({
    'A.fs': `module App.Locals
let target = "module"
type Wrap(size: int) =
    new (target: int, more: int) = Wrap(target + more)
    member _.Size = size
type Slot() =
    let mutable held = 0
    member _.Held with get () = held and set (target: int) = held <- target + 1
type OptB() =
    member _.Bind (a: 'a option, f: 'a -> 'b option) = Option.bind f a
    member _.Return (x: 'a) = Some x
    member _.MergeSources (a: 'a option, b: 'b option) = match a, b with Some x, Some y -> Some (x, y) | _ -> None
let opt = OptB()
let viaAndBang () =
    opt {
        let! a = Some 1
        and! target = Some 4
        return target + a
    }
let viaModule () = target
`,
  });
  it('of a constructor', () => {
    expect(links('A.fs', 'new')).toEqual(['instantiates 1003 Wrap']);
  });
  it('of a property\'s setter', () => {
    expect(links('A.fs', 'Held')).toEqual(['references 1007 held', 'references 1007 held']);
  });
  it('of `and!`', () => {
    expect(links('A.fs', 'viaAndBang').filter((l) => l.endsWith(' target'))).toEqual([]);
  });
  it('and the module\'s value is still what a bare use of the name means', () => {
    expect(links('A.fs', 'viaModule')).toEqual(['references 1002 target']);
  });
});

describe('the label of an optional argument is no value', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Mail() =
    member _.Send (a: int, ?post: int) = @@
module Use =
    let post = 5
    let second (m: Mail) (p: int option) = m.Send(1, ?post = p)
`,
  });
  it('links the call and nothing to the value of the label\'s name', () => {
    expect(links('A.fs', 'second')).toEqual(['calls 1003 Send', 'references 1002 Mail']);
  });
});

describe('a one-line `try … finally` does not end the module it is written in', () => {
  const links = indexed({
    'A.fs': `namespace Depot
module Chain =
    let rec drain (xs: (unit -> unit) list) =
        match xs with
        | [] -> ()
        | h :: t -> try h () finally drain t
    let next (x: int) = @@
`,
    'Use.fs': use('let a () = Chain.next 1\n'),
  });
  it('keeps what follows it in the module', () => {
    expect(links('Use.fs', 'a')).toEqual(['calls 1007 next']);
  });
});

/** The calls alone. */
const calls = (links: string[]): string[] => links.filter((l) => l.startsWith('calls '));

describe('a static method a base declares is an overload of the derived type\'s', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Crane() =
    static member Lift (n: int) = @@
type Tower() =
    inherit Crane()
    static member Lift (s: string) = @@
`,
    'Use.fs': use('let a () = Tower.Lift 1\nlet b () = Tower.Lift "x"\n'),
  });
  it('is chosen by the argument', () => {
    expect(calls(links('Use.fs', 'a'))).toEqual(['calls 1003 Lift']);
    expect(calls(links('Use.fs', 'b'))).toEqual(['calls 1006 Lift']);
  });
});

describe('a static method and an instance extension of its name are two members', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Dock() =
    static member Open () = @@
module DockExt =
    type Dock with
        member _.Open () = @@
`,
    'Use.fs': use('let onValue (d: Dock) = d.Open ()\nlet onType () = Dock.Open ()\n', ['DockExt']),
  });
  it('a value has the instance one, the type the static one', () => {
    expect(calls(links('Use.fs', 'onValue'))).toEqual(['calls 1006 Open']);
    expect(calls(links('Use.fs', 'onType'))).toEqual(['calls 1003 Open']);
  });
});

describe('a type\'s own static methods and its static extensions in scope are one set', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Gate() =
    static member Of (n: int) = @@
module GateExt =
    type Gate with
        static member Of (s: string) = @@
        static member Of (s: string, k: int) = @@
module Inner =
    type Gate with
        static member Of (b: bool) = @@
    let g () = Gate.Of true
    let h () = Gate.Of 1
`,
    'Use.fs': use('let a () = Gate.Of 1\nlet b () = Gate.Of "a"\nlet c () = Gate.Of("a", 1)\n', ['GateExt']),
  });
  it('where the extension is opened', () => {
    expect(calls(links('Use.fs', 'a'))).toEqual(['calls 1003 Of']);
    expect(calls(links('Use.fs', 'b'))).toEqual(['calls 1006 Of']);
    expect(calls(links('Use.fs', 'c'))).toEqual(['calls 1007 Of']);
  });
  it('and in the module that declares the extension', () => {
    expect(calls(links('A.fs', 'g'))).toEqual(['calls 1010 Of']);
    expect(calls(links('A.fs', 'h'))).toEqual(['calls 1003 Of']);
  });
});

describe('an interface written with type arguments is the one declared with them', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type IPort =
    abstract Ping: unit -> int
type IPort<'a> =
    abstract Ping: unit -> int
type P1() =
    interface IPort with
        member _.Ping () = @@
type P2() =
    interface IPort<int> with
        member _.Ping () = @@
`,
    'Use.fs': use('let plain (x: P1) = (x :> IPort).Ping ()\nlet applied (x: P2) = (x :> IPort<int>).Ping ()\n'),
  });
  it('whose member the call on the cast value reaches', () => {
    expect(calls(links('Use.fs', 'plain'))).toEqual(['calls 1003 Ping']);
    expect(calls(links('Use.fs', 'applied'))).toEqual(['calls 1005 Ping']);
  });
});

describe('how a place of an interpolated string is formatted names no type', () => {
  const links = indexed({
    'A.fs': `module Depot.Shown
type C = { Code: string }
type N() = class end
type IShape =
    abstract Area: float
type Square(size: float) =
    interface IShape with
        member _.Area = size * size
let shown (price: float) (at: System.DateTime) = $"{price:C} of {price,10:N} on {at:\`\`yyyy-MM-dd\`\`}, {price,-8}"
let braces (code: C) = $$"""{ "code": {{code.Code}}, "n": {{1.5:N}} }"""
let cast (square: Square) = $"{(square :> IShape).Area:N} and {square :> IShape}"
let typed (code: obj) = $"""{(code :?> C).Code} {(code: obj)}"""
`,
  });
  it('and has no link', () => {
    expect(links('A.fs', 'shown')).toEqual([]);
    expect(links('A.fs', 'braces')).toEqual(['references 1002 C', 'references 1002 Code']);
  });
  it('where a cast written there has one', () => {
    expect(links('A.fs', 'cast')).toEqual(['references 1004 IShape', 'references 1004 IShape', 'references 1005 Area', 'references 1006 Square']);
    expect(links('A.fs', 'typed')).toEqual(['references 1002 C', 'references 1002 Code']);
  });
});

describe('static and instance members of one name through a derived type', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Hull() =
    static member Mark () = @@
    member _.Scan () = @@
type Deck() =
    inherit Hull()
    member _.Mark (x: int) = @@
    static member Scan (x: int) = @@
type Mast() =
    inherit Deck()
module HullExt =
    type Hull with
        static member Mark (s: string) = @@
    type Deck with
        member _.Scan (s: string) = @@
`,
    'Use.fs': use('let a () = Mast.Mark ()\nlet b () = Mast.Mark "s"\nlet c (m: Mast) = m.Scan ()\nlet d (m: Mast) = m.Scan "s"\nlet e (m: Mast) = m.Mark 1\nlet f () = Mast.Scan 1\n', ['HullExt']),
  });
  it('the type reaches the static ones, a base\'s and an extension\'s among them', () => {
    expect(calls(links('Use.fs', 'a'))).toEqual(['calls 1003 Mark']);
    expect(calls(links('Use.fs', 'b'))).toEqual(['calls 1013 Mark']);
    expect(calls(links('Use.fs', 'f'))).toEqual(['calls 1008 Scan']);
  });
  it('a value reaches the instance ones', () => {
    expect(calls(links('Use.fs', 'c'))).toEqual(['calls 1004 Scan']);
    expect(calls(links('Use.fs', 'd'))).toEqual(['calls 1015 Scan']);
    expect(calls(links('Use.fs', 'e'))).toEqual(['calls 1007 Mark']);
  });
});

describe('methods that differ in their type parameters alone', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Reel() =
    member _.Spin () = @@
    member _.Spin<'U> () = @@
    member _.Spin<'U, 'V> () = @@
type Plain() =
    member _.Make () = @@
    member _.Run (n: int) = @@
    static member Go () = @@
type Generic() =
    inherit Plain()
    member _.Make<'U> () = @@
    member _.Run<'U> (n: int) = @@
    static member Go<'U> () = @@
`,
    'Use.fs': use('let none (r: Reel) = r.Spin ()\nlet one (r: Reel) = r.Spin<int> ()\nlet two (r: Reel) = r.Spin<int, string> ()\nlet make (g: Generic) = g.Make ()\nlet run (g: Generic) = g.Run 1\nlet go () = Generic.Go ()\nlet makeOne (g: Generic) = g.Make<int> ()\n'),
  });
  it('are told apart by the type arguments a call writes', () => {
    expect(calls(links('Use.fs', 'one'))).toEqual(['calls 1004 Spin']);
    expect(calls(links('Use.fs', 'two'))).toEqual(['calls 1005 Spin']);
    expect(calls(links('Use.fs', 'makeOne'))).toEqual(['calls 1012 Make']);
  });
  it('and a call that writes none means the one without type parameters', () => {
    expect(calls(links('Use.fs', 'none'))).toEqual(['calls 1003 Spin']);
    expect(calls(links('Use.fs', 'make'))).toEqual(['calls 1007 Make']);
    expect(calls(links('Use.fs', 'run'))).toEqual(['calls 1008 Run']);
    expect(calls(links('Use.fs', 'go'))).toEqual(['calls 1009 Go']);
  });
});

describe('a number with a unit of measure', () => {
  const links = indexed({
    'A.fs': `namespace Depot
[<Measure>] type kg
type Scale() =
    member _.Put (x: float<kg>) = @@
    member _.Put (x: obj) = @@
    member _.Tare (x: float<kg>) = @@
    member _.Tare (x: string) = @@
`,
    'Use.fs': use('let put (s: Scale) = s.Put 1\nlet literal (s: Scale) = s.Tare 1.0<kg>\nlet value (s: Scale) (w: float<kg>) = s.Tare w\n'),
  });
  it('is what no plain int converts to', () => {
    expect(calls(links('Use.fs', 'put'))).toEqual(['calls 1005 Put']);
  });
  it('is what a literal written with the unit is', () => {
    expect(calls(links('Use.fs', 'literal'))).toEqual(['calls 1006 Tare']);
    expect(calls(links('Use.fs', 'value'))).toEqual(['calls 1006 Tare']);
  });
});

describe('extensions of a type and of its base, opened one after the other', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Keel() = class end
type Rib() =
    inherit Keel()
module K1 =
    type Rib with
        static member Tag () = @@
        member _.Dip () = @@
module K2 =
    type Keel with
        static member Tag () = @@
        member _.Dip () = @@
`,
    'Use.fs': use('let onType () = Rib.Tag ()\nlet onValue (r: Rib) = r.Dip ()\n', ['K1', 'K2']),
  });
  it('a value has the one of the nearer type, the type the one opened last', () => {
    expect(calls(links('Use.fs', 'onValue'))).toEqual(['calls 1008 Dip']);
    expect(calls(links('Use.fs', 'onType'))).toEqual(['calls 1011 Tag']);
  });
});

describe('an extension is in scope from where it is declared', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Oar() = class end
module OarExt =
    type Oar with
        member _.Pull () = @@
`,
    'Use.fs': use('let before (o: Oar) = o.Pull ()\ntype Oar with\n    member _.Pull () = @@\nlet after (o: Oar) = o.Pull ()\n', ['OarExt']),
  });
  it('above it the opened one is meant, below it the file\'s own', () => {
    expect(calls(links('Use.fs', 'before'))).toEqual(['calls 1005 Pull']);
    expect(calls(links('Use.fs', 'after'))).toEqual(['calls 2006 Pull']);
  });
});

describe('a type\'s own method beside those of a base outside the project', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Pen() =
    inherit System.IO.StringWriter()
    member _.WriteLine (g: System.Guid) = @@
    member _.Flush<'U> () = @@
`,
    'Use.fs': use('let guid (p: Pen) (g: System.Guid) = p.WriteLine g\nlet flushOne (p: Pen) = p.Flush<int> ()\n'),
  });
  it('is meant where it takes the arguments as they are', () => {
    expect(calls(links('Use.fs', 'guid'))).toEqual(['calls 1004 WriteLine']);
    expect(calls(links('Use.fs', 'flushOne'))).toEqual(['calls 1005 Flush']);
  });
});

describe('a tuple handed whole, and a named argument', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Tub() =
    member _.Fill (x: int * int) = @@
    member _.Fill (x: int, y: int, z: int) = @@
    member _.Pour (first: int) = @@
    member _.Pour (other: int, ?more: int) = @@
`,
    'Use.fs': use('let pair (t: Tub) = t.Fill((1, 2))\nlet three (t: Tub) = t.Fill(1, 2, 3)\nlet named (t: Tub) = t.Pour(first = 1)\nlet named2 (t: Tub) = t.Pour(other = 1)\n'),
  });
  it('pick the overload that takes them', () => {
    expect(calls(links('Use.fs', 'pair'))).toEqual(['calls 1003 Fill']);
    expect(calls(links('Use.fs', 'three'))).toEqual(['calls 1004 Fill']);
    expect(calls(links('Use.fs', 'named'))).toEqual(['calls 1005 Pour']);
    expect(calls(links('Use.fs', 'named2'))).toEqual(['calls 1006 Pour']);
  });
});

describe('what one line holds', () => {
  const links = indexed({
    'A.fs': `namespace Depot
module Lines =
    let one () = @@
    let two () = @@
    let three () = @@
    type Cargo = Boxed of int | Loose of int | Gone
    let read (c: Cargo) = match c with Boxed r -> one () | Loose p -> two () | Gone -> three ()
    let pick = function Boxed _ -> one () | _ -> two ()
    let guard (c: Cargo) = try (match c with Boxed _ -> one () | _ -> failwith "x") with Failure _ -> two () | _ -> three ()
    let nested (c: Cargo) (d: Cargo) = match c with Boxed _ -> (match d with Loose _ -> one () | _ -> two ()) | _ -> three ()
    let rec drain (xs: (unit -> int) list) =
        match xs with
        | [] -> one ()
        | h :: t -> try h () finally drain t |> ignore
    let span () = { 1 .. 3 } |> Seq.length
    let grid () = [|1. .. 3.|] |> Array.length
    let ratio (x: float32) = match x with 1f -> one () | _ -> two ()
    let last () = @@
`,
    'Use.fs': use('let g () = Lines.last ()\nlet h () = Lines.span () + Lines.grid ()\n'),
  });
  const all = ['calls 1003 one', 'calls 1004 two', 'calls 1005 three'];

  it('every rule of a match, a function and a try', () => {
    expect(calls(links('A.fs', 'read'))).toEqual(all);
    expect(calls(links('A.fs', 'pick'))).toEqual(all.slice(0, 2));
    expect(calls(links('A.fs', 'guard'))).toEqual(all);
    expect(calls(links('A.fs', 'nested'))).toEqual(all);
  });
  it('a pattern of a later rule as a pattern', () => {
    expect(links('A.fs', 'read').filter((l) => l.endsWith(' Loose'))).toEqual(['references 1006 Loose']);
  });
  it('a try with its finally', () => {
    expect(calls(links('A.fs', 'drain'))).toEqual(['calls 1003 one', 'calls 1011 drain']);
  });
  it('a float32 without a point, in a pattern', () => {
    expect(calls(links('A.fs', 'ratio'))).toEqual(all.slice(0, 2));
  });
  it('and what follows a sequence in braces, or an array of numbers ending in a point', () => {
    expect(calls(links('Use.fs', 'g'))).toEqual(['calls 1018 last']);
    expect(calls(links('Use.fs', 'h'))).toEqual(['calls 1015 span', 'calls 1016 grid']);
  });
});

describe('every name a project writes means the declaration the compiler says: types, labels, cases, constructors, operators', () => {
  const links = indexed({
    'A.fs': `namespace Depot

type Kind =
    | First = 1
    | Second = 2

type Tag =
    { Name: string
      Weight: int }

type Crate =
    { Tag: Tag
      Count: int }

type Load =
    | Light of int
    | Heavy of Tag * int

type Wrap = Wrap of int

type Sink<'T> = 'T -> unit

type Scale(reading: int) =
    member _.Reading = reading
    member _.Add(n: int) = Scale(reading + n)
    static member Zero = Scale(0)
    static member Make() = Scale(1)

type Box<'T>(held: 'T) =
    member _.Held = held
    static member Empty() = Box<'T>(Unchecked.defaultof<'T>)

type Base<'T>(seed: 'T) =
    member _.Seed = seed

type Derived(n: int) =
    inherit Base<int>(n)
    new () = Derived(0)

type Fold = delegate of int -> int

type Folder<'T> = delegate of 'T -> 'T

type Mode =
    | Fast = 1

type Setting =
    | Mode of Mode
    | Other

type Dual =
    struct
        val Value: int
        new (value: int) = { Value = value }
    end
    static member Twice (d: Dual) = d.Value + d.Value

type Endo =
    struct
        val Value: string
        new (value: string) = { Value = value }
    end

type IRow =
    abstract Item: int -> int

type Row(cells: int list) =
    interface IRow with
        member r.Item index = r.Item index
    member _.Item (index: int) = cells.[index]

type Timer =
    static member After (ms: int) = ms
    static member Twice (ms: int) = Timer.After ms + Timer.After ms

type Chain<'T> =
    { status: Cell<'T> }
    member this.IsEmpty =
        match this.status with
        | Full _ -> false
        | Hollow -> true
    static member Blank : Chain<'T> = { status = Hollow }

and Cell<'T> =
    | Full of 'T * Chain<'T>
    | Hollow

type Code =
    | Fatal = 1
    | Minor = 2

type Exiter(colorizer: (Code -> int) option) =
    new (colorizer: Code -> int) = Exiter(Some colorizer)
    member _.Colorizer = colorizer

type IShape =
    abstract Area: int

type Shaped<'S when 'S :> IShape>(shape: 'S) =
    member _.Area = shape.Area

type IRank<'c, 'T when 'c :> IRank<'c, 'T> and 'T: comparison> =
    abstract Top: 'T

type Results = Choice<Tag [], exn>

exception Broken of message: string * code: Code * tag: Tag

type Stack<'T>(items: 'T list) =
    member _.Items = items
    interface System.IEquatable<Stack<'T>> with
        member _.Equals (other: Stack<'T>) = true

[<System.AttributeUsage(System.AttributeTargets.Method)>]
type NeedsCareAttribute(reason: string) =
    inherit System.Attribute()
    member _.Reason = reason

type Rope =
    | Nil
    | Unit of int
    | Join of Rope * Rope

type Outcome<'e, 't> =
    | Bad of 'e
    | Good of 't

[<AbstractClass>]
type Visitor() =
    abstract Visit<'S when 'S :> IShape> : shape: 'S -> Outcome<Tag, 'S>

type Origin<'m>() = class end

type Derived0() = class end

type Maker() =
    member _.Size = 1

type MakerAlias = Maker
`,
    'Use.fs': `module Depot.Use

type Joiner() =
    member _.Combine(f: Sink<int>, g: Sink<int>) : Sink<int> = fun b -> f b; g b

let outer (a: Sink<int>) (b: Sink<int>) : Sink<int> =
    let inner (c: Sink<int>) = c
    let viaLambda = fun (k: Sink<int>) -> k
    let typed: Sink<int> = inner a
    viaLambda typed

let build () = { Name = "a"; Weight = 1 }

let rebuild (t: Tag) = { t with Weight = 2 }

let nameOf { Name = n; Weight = _ } = n

let nested (c: Crate) = c.Tag.Name

let kind () = Kind.First

let made () = Scale.Make()

let zero () = Scale.Zero.Reading

let empty () = Box<int>.Empty()

let unwrap (Wrap n) = n

let pair (Wrap a, Wrap b) = a + b

let viaLet (w: Wrap) =
    let (Wrap n) = w
    n

let weigh load =
    match load with
    | Light n -> n
    | Heavy ({ Weight = w }, n) -> w + n

let scales () = Scale(3)

let boxed () = new Box<int>(3)

let derived () = Derived()

let folder () = Fold(fun n -> n + 1)

let quoted () = <@ Kind.First @>

let isFirst k =
    match k with
    | Kind.First -> true
    | _ -> false

let heavy () = Load.Heavy({ Name = "b"; Weight = 3 }, 1)

let held (b: Box<Tag>) = b.Held.Weight

let gfold () = Folder<int>(fun n -> n + 1)

let pick () = Mode Mode.Fast

let moded () = Mode

let twice (d: Dual) = Dual.Twice d

let cell (r: Row) = r.Item 0

let pairs (source: (int * int) option) =
    let (|Both|Neither|) l = match l with Some (a, b) -> Both (a, b) | None -> Neither
    match source with
    | Both (a, _) -> a
    | Neither -> 0

let other s =
    match s with
    | Other -> 0
    | Mode m -> int m

let wait () = Timer.Twice 5

let guarded (f: unit -> int) =
    try f ()
    with Broken _ as e -> 0

let thrown () = raise (Broken ("m", Code.Fatal, { Name = "n"; Weight = 1 }))

[<NeedsCare("slow")>]
let careful () = 1

let colored () = Exiter(fun (c: Code) -> int c)

let same (d: Rope) = match d with | Nil -> Nil | other -> other

let pairwise (source: Rope) =
    let (|Cons|Nil|) (l: Rope) = match l with Join (a, b) -> Cons (a, b) | _ -> Nil
    let d = match source with | Nil | Cons (_, Nil) -> Nil | Cons (x, _) -> x
    match 0 with
    | 0 -> Nil
    | _ -> d

let binder (x: int) = match x with | Fresh -> Fresh

let good a = Outcome<string, int>.Good a
let goodPiped a = a |> Outcome<string, int>.Good
let goodValue : int -> Outcome<string, int> = Outcome<string, int>.Good

type Derived() =
    inherit Depot.Origin<int> ()

let madeDerived = new Depot.Derived0()

let inline (++) (a: int) (b: int) : int = a
let inline (+) (a: Tag) (b: Tag) : Tag = a
let sumTags (a: Tag) (b: Tag) =
    (a
     + b)
    + a
let spread a b = a ++ b

let makerBuilt = Maker()
let makerSized (m: MakerAlias) = m.Size
let makerMatched (m: obj) = match m with | :? Maker -> 1 | _ -> 0

module Alternatives =
    type Parcel = { Name: string; Weight: int }
    let inPair (source: (Kind * Tag) option) =
        match source with
        | Some (Kind.First, { Weight = 1 } | _, { Weight = 2 }) -> 1
        | _ -> 0
    let (|Sorted|) (tag: Tag) = Kind.First, tag
    let sorted (source: Tag) =
        match source with
        | Sorted (Kind.First, { Weight = 1 } | _, { Weight = 2 }) -> 1
        | _ -> 0

module Assigned =
    type Counter() =
        member val Count = 0 with get, set
    let counter = Counter()
    counter.Count <- 3
`,
  });
  it.each<[string, string, string[]]>([
    ['A.fs', 'Tag', ['references 1007 Tag']],
    ['A.fs', 'Heavy', ['references 1007 Tag']],
    ['A.fs', 'Add', ['instantiates 1023 Scale']],
    ['A.fs', 'Zero', ['instantiates 1023 Scale']],
    ['A.fs', 'Make', ['instantiates 1023 Scale']],
    ['A.fs', 'Empty', ['instantiates 1029 Box']],
    ['A.fs', 'Derived', ['extends 1033 Base']],
    ['A.fs', 'new', ['instantiates 1036 Derived', 'instantiates 1092 Exiter', 'references 1053 Value', 'references 1060 Value', 'references 1088 Code']],
    ['A.fs', 'Mode', ['references 1044 Mode']],
    ['A.fs', 'Twice', ['calls 1073 After', 'calls 1073 After', 'references 1051 Dual', 'references 1053 Value', 'references 1053 Value', 'references 1072 Timer', 'references 1072 Timer']],
    ['A.fs', 'Item', ['calls 1070 Item']],
    ['A.fs', 'Row', ['implements 1064 IRow']],
    ['A.fs', 'status', ['references 1084 Cell']],
    ['A.fs', 'IsEmpty', ['references 1077 status', 'references 1085 Full', 'references 1086 Hollow']],
    ['A.fs', 'Blank', ['instantiates 1076 Chain', 'references 1076 Chain', 'references 1077 status', 'references 1086 Hollow']],
    ['A.fs', 'Full', ['references 1076 Chain']],
    ['A.fs', 'Exiter', ['references 1088 Code']],
    ['A.fs', 'Area', ['references 1097 Area']],
    ['A.fs', 'Shaped', ['references 1096 IShape']],
    ['A.fs', 'IRank', ['references 1102 IRank']],
    ['A.fs', 'Results', ['references 1007 Tag']],
    ['A.fs', 'Broken', ['references 1007 Tag', 'references 1088 Code']],
    ['A.fs', 'Stack', ['references 1109 Stack']],
    ['A.fs', 'Equals', ['references 1109 Stack']],
    ['A.fs', 'Join', ['references 1119 Rope', 'references 1119 Rope']],
    ['A.fs', 'Visit', ['references 1007 Tag', 'references 1096 IShape', 'references 1124 Outcome']],
    ['A.fs', 'MakerAlias', ['references 1136 Maker']],
    ['Use.fs', 'Joiner', []],
    ['Use.fs', 'Combine', ['references 1021 Sink', 'references 1021 Sink', 'references 1021 Sink']],
    ['Use.fs', 'outer', ['references 1021 Sink', 'references 1021 Sink', 'references 1021 Sink', 'references 1021 Sink', 'references 1021 Sink', 'references 1021 Sink']],
    ['Use.fs', 'build', ['instantiates 1007 Tag', 'references 1008 Name', 'references 1009 Weight']],
    ['Use.fs', 'rebuild', ['instantiates 1007 Tag', 'references 1007 Tag', 'references 1009 Weight']],
    ['Use.fs', 'nameOf', ['references 1008 Name', 'references 1009 Weight']],
    ['Use.fs', 'nested', ['references 1008 Name', 'references 1011 Crate', 'references 1012 Tag']],
    ['Use.fs', 'kind', ['references 1003 Kind', 'references 1004 First']],
    ['Use.fs', 'made', ['calls 1027 Make', 'references 1023 Scale']],
    ['Use.fs', 'zero', ['references 1023 Scale', 'references 1024 Reading', 'references 1026 Zero']],
    ['Use.fs', 'empty', ['calls 1031 Empty', 'references 1029 Box']],
    ['Use.fs', 'unwrap', ['references 1019 Wrap']],
    ['Use.fs', 'pair', ['references 1019 Wrap', 'references 1019 Wrap']],
    ['Use.fs', 'viaLet', ['references 1019 Wrap', 'references 1019 Wrap']],
    ['Use.fs', 'weigh', ['references 1009 Weight', 'references 1016 Light', 'references 1017 Heavy']],
    ['Use.fs', 'scales', ['instantiates 1023 Scale']],
    ['Use.fs', 'boxed', ['instantiates 1029 Box']],
    ['Use.fs', 'derived', ['instantiates 1036 Derived']],
    ['Use.fs', 'folder', ['instantiates 1040 Fold']],
    ['Use.fs', 'quoted', ['references 1003 Kind', 'references 1004 First']],
    ['Use.fs', 'isFirst', ['references 1003 Kind', 'references 1004 First']],
    ['Use.fs', 'heavy', ['calls 1017 Heavy', 'instantiates 1007 Tag', 'references 1008 Name', 'references 1009 Weight', 'references 1015 Load']],
    ['Use.fs', 'held', ['references 1007 Tag', 'references 1009 Weight', 'references 1029 Box', 'references 1030 Held']],
    ['Use.fs', 'gfold', ['instantiates 1042 Folder']],
    ['Use.fs', 'pick', ['calls 1048 Mode', 'references 1044 Mode', 'references 1045 Fast']],
    ['Use.fs', 'moded', ['references 1048 Mode']],
    ['Use.fs', 'twice', ['calls 1056 Twice', 'references 1051 Dual', 'references 1051 Dual']],
    ['Use.fs', 'cell', ['calls 1070 Item', 'references 1067 Row']],
    ['Use.fs', 'pairs', []],
    ['Use.fs', 'other', ['references 1048 Mode', 'references 1049 Other']],
    ['Use.fs', 'wait', ['calls 1074 Twice', 'references 1072 Timer']],
    ['Use.fs', 'guarded', ['references 1107 Broken']],
    ['Use.fs', 'thrown', ['instantiates 1007 Tag', 'instantiates 1107 Broken', 'references 1008 Name', 'references 1009 Weight', 'references 1088 Code', 'references 1089 Fatal']],
    ['Use.fs', 'careful', ['decorates 1114 NeedsCareAttribute']],
    ['Use.fs', 'colored', ['instantiates 1092 Exiter', 'references 1088 Code']],
    ['Use.fs', 'same', ['references 1119 Rope', 'references 1120 Nil', 'references 1120 Nil']],
    ['Use.fs', 'pairwise', ['references 1119 Rope', 'references 1119 Rope', 'references 1120 Nil', 'references 1120 Nil', 'references 1122 Join']],
    ['Use.fs', 'binder', []],
    ['Use.fs', 'good', ['calls 1126 Good', 'references 1124 Outcome']],
    ['Use.fs', 'goodPiped', ['calls 1126 Good', 'references 1124 Outcome']],
    ['Use.fs', 'goodValue', ['references 1124 Outcome', 'references 1124 Outcome', 'references 1126 Good']],
    ['Use.fs', 'Derived', ['extends 1132 Origin']],
    ['Use.fs', 'madeDerived', ['instantiates 1134 Derived0']],
    ['Use.fs', '(++)', []],
    ['Use.fs', '(+)', ['references 1007 Tag', 'references 1007 Tag', 'references 1007 Tag']],
    ['Use.fs', 'sumTags', ['calls 2115 (+)', 'calls 2115 (+)', 'references 1007 Tag', 'references 1007 Tag']],
    ['Use.fs', 'spread', ['calls 2114 (++)']],
    ['Use.fs', 'makerBuilt', ['instantiates 1136 Maker']],
    ['Use.fs', 'makerSized', ['references 1137 Size', 'references 1139 MakerAlias']],
    ['Use.fs', 'makerMatched', ['references 1136 Maker']],
    ['Use.fs', 'inPair', ['references 1003 Kind', 'references 1003 Kind', 'references 1004 First', 'references 1007 Tag', 'references 1009 Weight', 'references 1009 Weight']],
    ['Use.fs', 'sorted', ['references 1003 Kind', 'references 1004 First', 'references 1007 Tag', 'references 1009 Weight', 'references 1009 Weight', 'references 2132 Sorted']],
    ['Use.fs', 'Assigned', ['references 2140 Count', 'references 2141 counter']],
  ])('%s: %s', (file, name, expected) => {
    expect(links(file, name)).toEqual(expected);
  });
});

describe('the same for class lets, object expressions, function-typed values, constrained type parameters and a module beside a type of its name', () => {
  const links = indexed({
    'A.fs': `namespace Depot

open System.Threading.Tasks

type Info =
    | Named of label: string * count: int
    | Plain of string

type Cache<'T>() =
    static let refresh (x: 'T) = x
    static let mutable hits = 0
    let local (x: 'T) = x
    static member Touch (x: 'T) = hits <- hits + 1; refresh x
    member _.Go (x: 'T) = local x

type IStream =
    abstract Next: unit -> int
    abstract Stop: unit -> unit

type Seeded<'T>(seed: 'T) =
    abstract Step: unit -> 'T
    default _.Step () = seed
    member _.Seed = seed

type Holder() =
    member h.Own () = 1
    member h.Make () =
        { new IStream with
            member x.Next() = x.Stop(); h.Own ()
            member x.Stop() = () }

type Source(getStream: unit -> IStream) =
    member _.First () =
        let inner = getStream()
        inner.Next()

type Arg() = class end

type IFn<'t> =
    abstract Run : 't -> int

type IShape =
    abstract Area: int

module List =
    let skip (i: int) (l: 'T list) = l

module Task =
    let map (f: 'T -> 'U) (t: Task<'T>) : Task<'U> = Unchecked.defaultof<_>
`,
    'Use.fs': `namespace Depot

open System.Threading.Tasks

[<AutoOpen>]
module Extensions =
    type List<'T> with
        member this.Slice (a: int) = this |> List.skip a
    type Choice<'T, 'E> with
        static member Counted (t: Task<'T>) : Task<int> = Task.map (fun _ -> 1) t

module Use =
    let labelOf i =
        match i with
        | Named (label = l) -> l
        | Plain s -> s
    let named () = Named (label = "a", count = 1)
    let touched () = Cache<int>.Touch 1
    let stream () =
        { new IStream with
            member x.Next() = x.Stop(); 1
            member x.Stop() = ()
          interface System.IDisposable with
            member y.Dispose() = () }
    let derive () =
        { new Seeded<int>(1) with
            member b.Step () = b.Seed }
    let run (f: int -> IStream) (handler: exn -> IStream) =
        let a = (f 1).Next()
        let e = handler (exn "x")
        a + e.Next()
    let twice (make: unit -> unit -> IStream) = (make () ()).Next()
    let fn = { new IFn<Arg> with member _.Run _ = 1 }
    let flexible (s: #IShape) = s.Area
    let constrained<'S when 'S :> IShape> (s: 'S) = s.Area
    let skipped (l: int list) = List.skip 1 l
    let skippedPiped (l: int list) = l |> List.skip 1
    let viaModule (t: Task<int>) = Task.map id t
    let viaType () = Task.FromResult 1

module Shadow =
    type int = Arg
    let shadowed (x: int) = x
`,
  });
  it.each<[string, string, string[]]>([
    ['A.fs', 'Touch', ['calls 1010 refresh', 'references 1011 hits', 'references 1011 hits']],
    ['A.fs', 'Go', ['calls 1012 local']],
    ['A.fs', 'Next', ['calls 1018 Stop', 'calls 1026 Own']],
    ['A.fs', 'Make', ['instantiates 1016 IStream']],
    ['A.fs', '<IStream$anon@28>', ['implements 1016 IStream']],
    ['A.fs', 'Source', ['references 1016 IStream']],
    ['A.fs', 'First', ['calls 1017 Next']],
    ['Use.fs', 'List', []],
    ['Use.fs', 'Slice', ['calls 1046 skip']],
    ['Use.fs', 'Choice', []],
    ['Use.fs', 'Counted', ['calls 1049 map']],
    ['Use.fs', 'labelOf', ['references 1006 Named', 'references 1006 label', 'references 1007 Plain']],
    ['Use.fs', 'named', ['calls 1006 Named', 'references 1006 count', 'references 1006 label']],
    ['Use.fs', 'touched', ['calls 1013 Touch', 'references 1009 Cache']],
    ['Use.fs', 'stream', ['instantiates 1016 IStream']],
    ['Use.fs', '<IStream$anon@20>', ['implements 1016 IStream']],
    ['Use.fs', 'Next', ['calls 1018 Stop']],
    ['Use.fs', 'Stop', []],
    ['Use.fs', 'Dispose', []],
    ['Use.fs', 'derive', ['instantiates 1020 Seeded']],
    ['Use.fs', '<Seeded$anon@26>', ['extends 1020 Seeded']],
    ['Use.fs', 'Step', ['references 1023 Seed']],
    ['Use.fs', 'run', ['calls 1017 Next', 'calls 1017 Next', 'references 1016 IStream', 'references 1016 IStream']],
    ['Use.fs', 'twice', ['calls 1017 Next', 'references 1016 IStream']],
    ['Use.fs', '<IFn$anon@33>', ['implements 1039 IFn']],
    ['Use.fs', 'Run', []],
    ['Use.fs', 'fn', ['instantiates 1039 IFn', 'references 1037 Arg']],
    ['Use.fs', 'flexible', ['references 1042 IShape', 'references 1043 Area']],
    ['Use.fs', 'constrained', ['references 1042 IShape', 'references 1043 Area']],
    ['Use.fs', 'skipped', ['calls 1046 skip']],
    ['Use.fs', 'skippedPiped', ['calls 1046 skip']],
    ['Use.fs', 'viaModule', ['calls 1049 map']],
    ['Use.fs', 'viaType', []],
    ['Use.fs', 'int', ['references 1037 Arg']],
    ['Use.fs', 'shadowed', ['references 2042 int']],
  ])('%s: %s', (file, name, expected) => {
    expect(links(file, name)).toEqual(expected);
  });
});
describe('the same for indexers, members that list type parameters of their own, and what a call written with type arguments gives', () => {
  const links = indexed({
    'A.fs': `namespace Depot

type IPart =
    abstract Weight: int

type Crate<'T>(items: 'T[]) =
    member this.Items = items
    member this.Size = items.Length
    member this.Item with get (i: int) = items.[i]

type Crate internal (n: int) =
    member this.Count = n
    static member Make () = Shelf(1)
    static member Create<'T> () = Shelf(2)
    static member Of<'T> (x: 'T) = new Crate<'T>([| x |])
    static member Pick<'A, 'B> (a: 'A, b: 'B) = Shelf(3)
    static member Pick<'A> (a: 'A, b: int) = new Crate<'A>([| a |])

and Shelf(n: int) =
    inherit Crate(n)
    member this.Rows = n
    member this.Item with get (row: int) : Crate<int> = Crate<int>([| row |])
    member this.Top = this.[0]
    member this.Next = this[1]
`,
    'Use.fs': `module Depot.Use

let made () = Crate.Make().Rows
let created () = Crate.Create<int>().Rows
let ofOne () = Crate.Of<int>(1).Size
let ofAny () = Crate.Of("a").Size
let kept () =
    let shelf = Crate.Create<string>()
    shelf.Count
let pickedTwo () = Crate.Pick<int, string>(1, "a").Rows
let pickedOne () = Crate.Pick<string>("a", 1).Size
let row (s: Shelf) = s.[0].Size
let rowNew (s: Shelf) = s[1].Items
let item (c: Crate<string>) i = c.[i]
let spread
    (s: Shelf) =
    Crate.Pick<
        int,
        string
     >(
        s.Rows,
        "a"
    )
let applied (f: int list -> int) = f [ 1 ]
`,
  });
  it.each<[string, string, string[]]>([
    ['A.fs', 'Item', ['instantiates 1006 Crate', 'references 1006 Crate']],
    ['A.fs', 'Make', ['instantiates 1019 Shelf']],
    ['A.fs', 'Create', ['instantiates 1019 Shelf']],
    ['A.fs', 'Of', ['instantiates 1006 Crate']],
    ['A.fs', 'Pick', ['instantiates 1006 Crate', 'instantiates 1019 Shelf']],
    ['A.fs', 'Shelf', ['extends 1011 Crate']],
    ['A.fs', 'Top', ['references 1022 Item']],
    ['A.fs', 'Next', ['references 1022 Item']],
    ['Use.fs', 'made', ['calls 1013 Make', 'references 1011 Crate', 'references 1021 Rows']],
    ['Use.fs', 'created', ['calls 1014 Create', 'references 1011 Crate', 'references 1021 Rows']],
    ['Use.fs', 'ofOne', ['calls 1015 Of', 'references 1008 Size', 'references 1011 Crate']],
    ['Use.fs', 'ofAny', ['calls 1015 Of', 'references 1008 Size', 'references 1011 Crate']],
    ['Use.fs', 'kept', ['calls 1014 Create', 'references 1011 Crate', 'references 1012 Count']],
    ['Use.fs', 'pickedTwo', ['calls 1016 Pick', 'references 1011 Crate', 'references 1021 Rows']],
    ['Use.fs', 'pickedOne', ['calls 1017 Pick', 'references 1008 Size', 'references 1011 Crate']],
    ['Use.fs', 'row', ['references 1008 Size', 'references 1019 Shelf', 'references 1022 Item']],
    ['Use.fs', 'rowNew', ['references 1007 Items', 'references 1019 Shelf', 'references 1022 Item']],
    ['Use.fs', 'item', ['references 1006 Crate', 'references 1009 Item']],
    ['Use.fs', 'spread', ['calls 1016 Pick', 'references 1011 Crate', 'references 1019 Shelf', 'references 1021 Rows']],
    ['Use.fs', 'applied', []],
  ])('%s: %s', (file, name, expected) => {
    expect(links(file, name)).toEqual(expected);
  });
});

describe('the same where a local stands in the place of a declaration: a pattern\'s argument, an operator, a struct tuple', () => {
  const links = indexed({
    'A.fs': `module Shadowed

type Conversions =
    static member AsInteger(text: string) = if text.Length > 0 then Some text.Length else None

type Doc() =
    member _.Size = 1

type Sink =
    static member Take(x: int) = 1
    static member Take(x: string) = 2

let asLength (text: string) = Some text.Length
let prefix = "ab"
let (|Parse|_|) func (value: string) = func value
let (|StartsWith|_|) (start: string) (value: string) = if value.StartsWith start then Some() else None
let ( +. ) (a: Doc) (b: Doc) = a

let classify (value: string) =
    match value with
    | Parse Conversions.AsInteger 0 -> "zero"
    | Parse asLength n -> string n
    | StartsWith prefix -> "prefixed"
    | _ -> "other"

let shadowed (value: string) (prefix: string) (asLength: string -> int option) =
    match value with
    | Parse asLength n -> string n
    | StartsWith prefix -> prefix
    | _ -> "other"

let locally (value: string) (prefix: string) =
    let (|Starts|_|) (start: string) (text: string) = if text.StartsWith start then Some() else None
    match value with
    | Starts prefix -> prefix
    | Parse asLength n -> string n
    | _ -> "other"

let spaced (a: Doc) (b: Doc) = (a +. b).Size

let localOperator () =
    let (+.) (x: int) (y: int) = x + y
    1 +. 2

let parameterOperator (( +. ): int -> int -> int) = 1 +. 2

let overStruct () =
    let struct (s, _) = struct ("a", 1)
    Sink.Take s

type Shape =
    | Circle of float
    | Rect of float * float

let r = 1.0
let area s =
    match s with
    | Circle r -> r
    | Rect (w, h) -> w * h
`,
  });
  it.each<[string, string[]]>([
    // What an active pattern is given before the value it matches is an expression, read where the pattern is written.
    ['classify', [
      'references 1003 Conversions', 'references 1004 AsInteger', 'references 1013 asLength', 'references 1014 prefix',
      'references 1015 Parse', 'references 1015 Parse', 'references 1016 StartsWith',
    ]],
    ['shadowed', ['references 1015 Parse', 'references 1016 StartsWith']],
    ['locally', ['references 1013 asLength', 'references 1015 Parse']],
    ['spaced', ['calls 1017 (+.)', 'references 1006 Doc', 'references 1006 Doc', 'references 1007 Size']],
    ['localOperator', []],
    ['parameterOperator', []],
    ['overStruct', ['calls 1011 Take', 'references 1009 Sink']],
    // What a union case holds is bound anew, whatever the module declares under the name.
    ['area', ['references 1052 Circle', 'references 1053 Rect']],
  ])('%s', (name, expected) => {
    expect(links('A.fs', name)).toEqual(expected);
  });
});

describe('the type a nested type is written through is the type that holds it', () => {
  const links = indexed({
    'Lib.cs': `namespace Depot;
public class Crate {
    public class Label { }
    public class Tag<T> { }
    public static int Count = 0;
}
`,
    'Use.fs': `module App.Use
open Depot
let annotated (l: Crate.Label) = 1
let tested (o: obj) = o :? Crate.Label
let built () = Crate.Label()
let made () = new Crate.Label()
let ofType () = typeof<Crate.Label>
let generic (t: Crate.Tag<int>) = 1
let shadowed (Crate: int) (l: Crate.Label) = Crate
let listed (ls: Crate.Label list) = 1
let counted () = Crate.Count
`,
  });
  it.each([
    ['annotated', ['references 1002 Crate', 'references 1003 Label']],
    ['tested', ['references 1002 Crate', 'references 1003 Label']],
    ['ofType', ['references 1002 Crate', 'references 1003 Label']],
    ['generic', ['references 1002 Crate', 'references 1004 Tag']],
    ['shadowed', ['references 1002 Crate', 'references 1003 Label']],
    ['listed', ['references 1002 Crate', 'references 1003 Label']],
    ['counted', ['references 1002 Crate', 'references 1005 Count']],
  ])('%s', (name, expected) => {
    expect(links('Use.fs', name)).toEqual(expected);
  });
  it('and so where the nested type is built', () => {
    expect(links('Use.fs', 'built')).toEqual(expect.arrayContaining(['references 1002 Crate']));
    expect(links('Use.fs', 'made')).toEqual(expect.arrayContaining(['references 1002 Crate']));
  });
});

describe('a constructor written with `new` calls what the type it builds declares, through the name it gives the object', () => {
  const links = indexed({
    'A.fs': `namespace Depot
type Tool() =
    member _.Go(x: int) = @@
    member _.Go(x: string) = @@
type First(n: int) =
    new(x: string) as this = First(1) then this.Run(x) |> ignore
    member _.Run(x: int) = @@
    member _.Run(x: string) = @@
type Second(n: int) =
    new(x: float) as me =
        Second(2)
        then
            me.Run(1) |> ignore
            me.Mark()
    member _.Run(x: int) = @@
    member _.Run(x: string) = @@
    member _.Mark() = @@
type Third(n: int) =
    new(t: Tool, s: string) = Third(t.Go(s).Length) then t.Go(1) |> ignore
`,
  });
  const calls = (type: string): string[] => links('A.fs', 'new').filter((l) => l.startsWith('calls ')).filter((l) => owners[type]!.some((name) => l.endsWith(` ${name}`)));
  const owners: Record<string, string[]> = { First: ['Run'], Second: ['Mark'], Third: ['Go'] };
  it('by the name after `as`, in the code after `then`', () => {
    expect(links('A.fs', 'new').filter((l) => l.startsWith('calls ') && / (Run|Mark)$/.test(l))).toEqual(['calls 1008 Run', 'calls 1015 Run', 'calls 1017 Mark']);
    expect(calls('Second')).toEqual(['calls 1017 Mark']);
  });
  it('and in the arguments it builds the object with', () => {
    expect(calls('Third')).toEqual(['calls 1003 Go', 'calls 1004 Go']);
  });
});

describe('an extension method the project adds to a type of .NET is chosen among that type\'s own methods of the name', () => {
  const links = indexed({
    'A.fs': `namespace Depot
open System.Runtime.CompilerServices
[<Extension>]
type TextMore =
    [<Extension>] static member Contains(s: string, n: int) = @@
    [<Extension>] static member Trim(s: string, n: int) = @@
    [<Extension>] static member EndsWith(s: string, o: obj) = @@
    [<Extension>] static member StartsWith(s: string, v: string) = @@
    [<Extension>] static member IndexOf(s: string, v: int) = @@
    [<Extension>] static member PadLeft(s: string, v: obj) = @@
module Use =
    let added1 (s: string) = s.Contains(1)
    let added2 (s: string) = s.Trim(1)
    let added3 (s: string) = s.IndexOf(1)
    let added4 (s: string) = s.PadLeft("a")
    let added5 (s: string) = s.EndsWith(1)
    let own1 (s: string) = s.Contains("a")
    let own2 (s: string) = s.Trim()
    let own3 (s: string) = s.EndsWith("a")
    let own4 (s: string) = s.StartsWith("a")
    let own5 (s: string) = s.PadLeft(1)
    let other (xs: System.Collections.Generic.List<int>) = xs.Contains(1)
`,
  });
  it.each([
    ['added1', ['calls 1005 Contains']],
    ['added2', ['calls 1006 Trim']],
    ['added3', ['calls 1009 IndexOf']],
    ['added4', ['calls 1010 PadLeft']],
    ['added5', ['calls 1007 EndsWith']],
    ['own1', []],
    ['own2', []],
    ['own3', []],
    ['own4', []],
    ['own5', []],
    ['other', []],
  ])('%s', (name, expected) => {
    expect(links('A.fs', name)).toEqual(expected);
  });
});

describe('a type declared inside a generic one is named after the outer type\'s arguments', () => {
  const links = indexed({
    'Lib.cs': `namespace Depot;
public class Shelf<T> {
    public class Slot { public int Size = 0; }
    public class Pair<U> { }
    public class Row { public class Cell { } }
}
`,
    'Use.fs': `module App.Use
open Depot
let annotated (s: Shelf<int>.Slot) = s.Size
let tested (o: obj) = o :? Shelf<int>.Slot
let ofType () = typeof<Shelf<int>.Slot>
let generic (p: Shelf<int>.Pair<string>) = 1
let deep (c: Shelf<int>.Row.Cell) = 1
let listed (xs: Shelf<int>.Slot list) = 1
let returned (o: obj) : Shelf<int>.Slot = downcast o
let qualified (s: Depot.Shelf<int>.Slot) = 1
`,
  });
  it.each([
    ['annotated', ['references 1002 Shelf', 'references 1003 Size', 'references 1003 Slot']],
    ['tested', ['references 1002 Shelf', 'references 1003 Slot']],
    ['ofType', ['references 1002 Shelf', 'references 1003 Slot']],
    ['generic', ['references 1002 Shelf', 'references 1004 Pair']],
    ['deep', ['references 1002 Shelf', 'references 1005 Cell', 'references 1005 Row']],
    ['listed', ['references 1002 Shelf', 'references 1003 Slot']],
    ['returned', ['references 1002 Shelf', 'references 1003 Slot']],
    ['qualified', ['references 1002 Shelf', 'references 1003 Slot']],
  ])('%s', (name, expected) => {
    expect(links('Use.fs', name)).toEqual(expected);
  });
});

/** The types and cases an indexed project declares in `file`, as `line kind name`. */
function typesDeclared(fixture: Files, file: string): () => string[] {
  let dir = '';
  let declared: string[] = [];
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-says-'));
    for (const [rel, content] of Object.entries(fixture)) fs.writeFileSync(path.join(dir, rel), content);
    const items = Object.keys(fixture).filter((n) => n.endsWith('.fs')).map((f) => `<Compile Include="${f}" />`).join('');
    fs.writeFileSync(path.join(dir, 'App.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`);
    const cg = await CodeGraph.init(dir, { index: true });
    declared = cg.getNodesInFile(file)
      .filter((n) => ['class', 'struct', 'union', 'type_alias', 'enum_member'].includes(n.kind))
      .map((n) => `${n.startLine} ${n.kind} ${n.name}`)
      .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
    cg.close();
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  return () => declared;
}

describe('`type A = B` is another name of the type `B` where one is in scope, and else a union of the one case `B`', () => {
  const fixture: Files = {
    'Types.fs': `namespace Depot
type Order = { Id: int }
type Shape = Circle | Square
`,
    'Use.fs': `module App.Use
open System.Text
open Depot
type Pick = Circle
type Marker = Marker
type Early = Later
type Later = { N: int }
type Builder = StringBuilder
type Basket = Order
type Chain = Basket
type First = Second
and Second = { M: int }
let p: Pick = Pick.Circle
let m = Marker
let e: Early = Early.Later
let b (x: Builder) = x.Length
let c (x: Chain) = x.Id
let f (x: First) = x.M
let s = Circle
`,
  };
  const links = indexed(fixture);
  const declared = typesDeclared(fixture, 'Use.fs');

  it('declares the type as what it is, and a case only where there is one', () => {
    expect(declared()).toEqual([
      '4 enum_member Circle', '4 union Pick',
      '5 enum_member Marker', '5 union Marker',
      '6 enum_member Later', '6 union Early',
      '7 class Later',
      '8 type_alias Builder',
      '9 type_alias Basket',
      '10 type_alias Chain',
      '11 type_alias First',
      '12 class Second',
    ]);
  });
  it.each([
    ['Basket', ['references 1002 Order']],
    ['Chain', ['references 2009 Basket']],
    ['First', ['references 2012 Second']],
    ['p', ['references 2004 Circle', 'references 2004 Pick', 'references 2004 Pick']],
    ['e', ['references 2006 Early', 'references 2006 Early', 'references 2006 Later']],
    ['c', ['references 1002 Id', 'references 2010 Chain']],
    ['f', ['references 2011 First', 'references 2012 M']],
    ['s', ['references 2004 Circle']],
  ])('%s', (name, expected) => {
    expect(links('Use.fs', name)).toEqual(expected);
  });
});

describe('`type A = B` where `B` is a type C# declares, behind an access, in a module and under `#if`', () => {
  const declared = typesDeclared({
    'Lib.cs': `namespace Depot;
public class Crate { public int Count = 0; }
public class Tray<T> { }
public enum Tone { Low, High }
`,
    'Use.fs': `module App.Use
open Depot
type Box = Crate
type private Hidden = Crate
type Gen<'T> = Tray<'T>
type Loud = Tone
type Far = Depot.Crate
[<RequireQualifiedAccess>]
type Mark = Stamp
module Inner =
    type Deep = Crate
    type Own = Own
#if NEVER
type Cond = Crate
#else
type Cond = Missing
#endif
`,
  }, 'Use.fs');

  it('declares each as the compiler reads it', () => {
    expect(declared()).toEqual([
      '3 type_alias Box',
      '4 type_alias Hidden',
      '5 type_alias Gen',
      '6 type_alias Loud',
      '7 type_alias Far',
      '8 union Mark', '9 enum_member Stamp',
      '11 type_alias Deep',
      '12 enum_member Own', '12 union Own',
      '14 type_alias Cond',
      '16 enum_member Missing', '16 union Cond',
    ]);
  });
});

describe('each binding `and` joins to a `let rec` is a declaration of its own, and what its body calls is its own', () => {
  // The compiler takes no such group without `rec` (FS0576), none on one line (FS0010), and no pattern after `and` (FS3521).
  const links = indexed({
    'Base.fs': `module Base
let hit (x: int) = x
let miss (x: int) = x + 1
`,
    'Top.fs': `module rec Top
open Base
let rec one () = hit 1
and two () = miss 2 + one ()
and three () = hit 3 + two ()
let rec shown () = hit 1
and private hidden () = miss (shown ())
let rec plain () = hit 1
and [<CompiledName("Named")>] named () = miss (plain ())
let rec opened () = match hit 1 with Even -> 1 | Odd -> 2
and (|Even|Odd|) n = if miss n = 1 then Even else Odd
let rec typed (x: int) = hit x
and given (x: int) : int = if x = 0 then miss x else typed x
and inline inlined (x: int) = hit x
and generic<'T> (x: 'T) (y: int) = miss y
and lambda = fun x -> miss x
and block x =
    let y = miss x
    hit (typed y)
module Inner =
    let rec inOne () = hit 1
    and private inTwo () = miss 2 + inOne ()
    let after () = inTwo ()
`,
    'Within.fs': `module Within
open Base
let inBody x =
    let rec one y = hit y
    and two y = miss y + one y
    one x + two x
let around miss =
    let rec hit y = Base.miss y
    and other y = hit y
    hit miss + other miss
type Class(x: int) =
    let rec one y = hit y
    and two y = miss (x + one y)
    and three y = hit (two y)
    member _.Run() = three 1
type Shared() =
    static let rec one y = hit y
    and two y = miss (one y)
    static member Run() = two 1
`,
  });
  const called = (file: string, name: string): string[] => links(file, name).filter((link) => link.startsWith('calls ') && !link.includes('('));
  it.each([
    ['one', ['calls 1002 hit']],
    ['two', ['calls 1003 miss', 'calls 2003 one']],
    ['three', ['calls 1002 hit', 'calls 2004 two']],
    ['hidden', ['calls 1003 miss', 'calls 2006 shown']],
    ['named', ['calls 1003 miss', 'calls 2008 plain']],
    ['opened', ['calls 1002 hit']],
    ['(|Even|Odd|)', ['calls 1003 miss']],
    ['typed', ['calls 1002 hit']],
    ['given', ['calls 1003 miss', 'calls 2012 typed']],
    ['inlined', ['calls 1002 hit']],
    ['generic', ['calls 1003 miss']],
    ['lambda', ['calls 1003 miss']],
    ['block', ['calls 1002 hit', 'calls 1003 miss', 'calls 2012 typed']],
    ['inOne', ['calls 1002 hit']],
    ['inTwo', ['calls 1003 miss', 'calls 2021 inOne']],
    ['after', ['calls 2022 inTwo']],
    ['Top', []],
    ['Inner', []],
  ])('of a module: %s', (name, expected) => {
    expect(called('Top.fs', name)).toEqual(expected);
  });
  it.each([
    ['inBody', ['calls 1002 hit', 'calls 1003 miss']],
    ['around', ['calls 1003 miss']],
    ['one', ['calls 1002 hit', 'calls 1002 hit']],
    ['two', ['calls 1003 miss', 'calls 1003 miss', 'calls 3012 one', 'calls 3017 one']],
    ['three', ['calls 1002 hit', 'calls 3013 two']],
    ['Run', ['calls 3014 three', 'calls 3018 two']],
    ['Class', []],
    ['Within', []],
  ])('of a function or a class: %s', (name, expected) => {
    expect(called('Within.fs', name)).toEqual(expected);
  });
});

describe('`type A = B` indexed by the built command line, which parses in worker threads', () => {
  let dir = '';
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('declares another name of a type as one, with no case', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-says-'));
    fs.writeFileSync(path.join(dir, 'Types.fs'), 'namespace Depot\ntype Order = { Id: int }\n');
    fs.writeFileSync(path.join(dir, 'Use.fs'), 'module App.Use\nopen Depot\ntype Basket = Order\ntype Marker = Stamp\n');
    fs.writeFileSync(path.join(dir, 'App.fsproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Types.fs" /><Compile Include="Use.fs" /></ItemGroup></Project>\n');
    execFileSync(process.execPath, [path.resolve(__dirname, '../dist/bin/codegraph.js'), 'init', '-y', dir], { encoding: 'utf8', stdio: 'pipe' });
    const cg = CodeGraph.openSync(dir);
    const declared = cg.getNodesInFile('Use.fs').filter((n) => n.startLine > 2).map((n) => `${n.startLine} ${n.kind} ${n.name}`).sort();
    cg.close();
    expect(declared).toEqual(['3 type_alias Basket', '4 enum_member Stamp', '4 union Marker']);
  });
});
