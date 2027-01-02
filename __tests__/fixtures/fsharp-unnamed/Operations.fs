module Acme.Operations
type State = { Name: string; Size: int }
type Dsl() =
    member _.Yield(_: unit) = { Name = ""; Size = 0 }
    member _.Run(s: State) = s
    [<CustomOperation("name")>] member _.Name(s: State, n: string) = { s with Name = n }
    [<CustomOperation "size">] member _.Size(s: State, n: int) = { s with Size = n }
    [<CustomOperation("size")>] member _.Size(s: State, n: string) = { s with Size = n.Length }
    [<CustomOperation("both")>] member _.Both(s: State, n: string, k: int) = { Name = n; Size = k }
    [<CustomOperation("reset")>] member _.Reset(s: State) = { Name = ""; Size = 0 }
    member _.Zero() = { Name = ""; Size = 0 }
let dsl = Dsl()
type Sub() =
    inherit Dsl()
    [<CustomOperation("extra")>] member _.Extra(s: State) = s
let sub = Sub()
let name (x: int) = x
let use_a1 () = dsl { name "x" } // 4 5 6
let use_a2 () = dsl { // 4 5 6 7
    name "x"
    size 3 }
let use_a3 () = dsl { // 4 5 8 9 10
    size "abc"
    both "x" 3
    reset }
let use_a4 () = sub { // 4 5 6 15
    name "x"
    extra }
let use_a5 () = dsl { () } // 5 11
let use_a6 () = name 3 // 17
type Q() =
    member _.Source(xs: seq<'a>) = xs
    member _.For(xs: seq<'a>, f: 'a -> seq<'b>) : seq<'b> = Seq.collect f xs
    member _.Yield(x: 'a) : seq<'a> = Seq.singleton x
    member _.Zero() : seq<'a> = Seq.empty
    [<CustomOperation("where", MaintainsVariableSpace = true)>] member _.Where(xs: seq<'a>, [<ProjectionParameter>] f: 'a -> bool) : seq<'a> = Seq.filter f xs
    [<CustomOperation("select")>] member _.Select(xs: seq<'a>, [<ProjectionParameter>] f: 'a -> 'b) : seq<'b> = Seq.map f xs
    [<CustomOperation("take", MaintainsVariableSpace = true)>] member _.Take(xs: seq<'a>, n: int) : seq<'a> = Seq.truncate n xs
let q = Q()
type Item(v: int) =
    member _.V = v
    member _.Twice() = v * 2
let use_b1 (xs: int list) = q { // 32 33 34 36 37
    for x in xs do
    where (x > 1)
    select (x + 1) }
let use_b2 (xs: Item list) = q { // 32 33 34 36 37 38 42
    for x in xs do
    where (x.Twice() > 1)
    take 3
    select (x.Twice()) }
let use_b3 (xs: Item list) = q { // 32 33 34 36 37 42
    for x in xs do
    let y = x.Twice()
    where (y > 1)
    select x }
let use_b4 (xs: int list) = q { // 32 33 34 36
    for x in xs do
    where (x > 1)
    for y in xs do
    yield x + y }
type App() =
    member _.Bind(o: 'a option, f: 'a -> 'b option) = Option.bind f o
    member _.Return(x: 'a) = Some x
    [<CustomOperation("check", MaintainsVariableSpaceUsingBind = true)>] member _.Check(o: 'a option, [<ProjectionParameter>] f: 'a -> bool) = Option.filter f o
let app = App()
let use_c1 (o: int option) = app { // 63 64 65
    let! x = o
    check (x > 1)
    return x }
let use_c2 (o: int option) = app { // 63 64 65
    let! x = o
    let! y = o
    check (x > y)
    return x + y }
type Bare() =
    [<CustomOperation>] member _.Named(s: int, n: int) = s + n
    member _.Yield(x: unit) = 0
let bare = Bare()
let use_c3 () = bare { Named 3 } // 77 78
