module Acme.Applicative
open System
type M<'T> = { Get: unit -> 'T }
let m x = { Get = fun () -> x }
type App() =
    member _.Bind(o: M<'a>, f: 'a -> M<'b>) : M<'b> = f (o.Get ())
    member _.BindReturn(o: M<'a>, f: 'a -> 'b) : M<'b> = m (f (o.Get ()))
    member _.Bind2(a: M<'a>, b: M<'b>, f: 'a * 'b -> M<'c>) : M<'c> = f (a.Get (), b.Get ())
    member _.MergeSources(a: M<'a>, b: M<'b>) : M<'a * 'b> = m (a.Get (), b.Get ())
    member _.MergeSources3(a: M<'a>, b: M<'b>, c: M<'c>) : M<'a * 'b * 'c> = m (a.Get (), b.Get (), c.Get ())
    member _.Return(x: 'a) : M<'a> = m x
    member _.ReturnFrom(x: M<'a>) : M<'a> = x
    member _.Source(x: M<'a>) : M<'a> = x
    member _.Source(x: 'a list) : M<'a> = m x.Head
    member _.Source(x: Lazy<'a>) : M<'a> = m x.Value
    member _.Source(x: seq<'a>) : seq<'a> = x
    member _.For(xs: seq<'a>, f: 'a -> M<unit>) : M<unit> = m ()
    member _.For(xs: M<'a>, f: 'a -> M<unit>) : M<unit> = m ()
    member _.While(g: unit -> bool, b: unit -> M<unit>) : M<unit> = m ()
    member _.Zero() : M<unit> = m ()
    member _.Delay(f: unit -> M<'a>) : unit -> M<'a> = f
    member _.Run(f: unit -> M<'a>) : M<'a> = f ()
    member _.Combine(a: M<unit>, b: unit -> M<'a>) : M<'a> = b ()
let app = App()
type NoDelay() =
    member _.Bind(o: 'a option, f: 'a -> 'b option) = Option.bind f o
    member _.Return(x: 'a) = Some x
let nd = NoDelay()
let use_a1 (o: M<int>) = app { let! x = o in return x } // 7 13 21 22
let use_a2 (o: M<int>) = app { // 7 13 21 22
    let! x = o
    let y = x + 1
    return y }
let use_a3 (o: M<int>) = app { // 7 13 21 22
    let! x = o
    if x > 1 then return x else return 0 }
let use_a4 (o: M<int>) = app { // 6 11 12 13 21 22
    let! x = o
    match x with
    | 1 -> return 1
    | _ -> return! o }
let use_a5 (o: M<int>) = app { // 8 11 13 21 22
    let! x = o
    and! y = o
    return x + y }
let use_a6 (o: M<int>) = app { // 7 10 13 21 22
    let! x = o
    and! y = o
    and! z = o
    return x + y + z }
let use_a7 (o: M<int>) = app { // 7 9 10 13 21 22
    let! x = o
    and! y = o
    and! z = o
    and! w = o
    return x + y + z + w }
let use_a8 (o: M<int>) = app { // 7 8 13 21 22
    let! x = o
    and! y = o
    let! z = o
    return x + y + z }
let use_a9 (o: Lazy<int>) = app { // 6 7 14 15 21 22
    let! x = o
    let! y = [1]
    return x + y }
let use_b1 (o: M<unit>) = app { // 7 13 21 22
    do! o
    return 1 }
let use_b2 (o: M<unit>) = app { // 7 13 21 22
    do! o }
let use_b3 (o: M<int>) = app { // 7 13 21 22
    let! x = o
    printfn "%d" x
    return x }
let use_b4 (o: M<int>) = app { // 7 13 21 22
    let! x = o
    if x > 1 then printfn "%d" x
    return x }
let use_b5 (o: M<int>) = app { // 6 11 13 14 18 20 21 22 23
    let! x = o
    for i in [1; 2] do printfn "x"
    return x }
let use_b6 (n: int) = app { // 11 16 17 20 21 22 23
    for i = 1 to n do printfn "x"
    return 1 }
let use_b7 (n: int) = app { // 11 16 17 20 21 22 23
    for i in 1 .. n do printfn "x"
    return 1 }
let use_b8 (o: M<int option>) = app { // 6 11 13 21 22
    match! o with
    | Some x -> return x
    | None -> return 0 }
let use_b9 (o: M<int>) = app { return! o } // 12 13 21 22
let use_c1 (o: int option) = nd { let! x = o in return x } // 26 27
let use_c2 (o: int option) = nd { // 26 27
    let! x = o
    let! y = o
    return x + y }
let use_c3 (o: M<int>) = app { // 6 11 13 19 20 21 22 23
    let! x = o
    while! app { return x > 1 } do printfn "a"
    return x }
