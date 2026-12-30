module Gap3

module FastImpl =
    let run (x: int) = x
    let only (x: int) = x
module SlowImpl =
    let run (x: int) = x + 1
module Late =
    let run (x: int) = x + 2

#if !FAST
open SlowImpl
#else
open FastImpl
#endif

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: bool) = 3
    static member Named(count: int) = 1
    static member Named(count: bool) = 2

let pair (x: int) (y: int) : string = string (x + y)

let underCondition () = run 1
#if FAST
let inFastBuild () = only 1
#endif
let continued (a: int) (b: int) =
    Pick.Of(pair a
              -b)
let continuedInfix (a: int) (b: int) =
    Pick.Of(a
            - b)
let named () = Pick.Named(count = 1)
let sameColumn (a: int) (b: int) =
    let r =
        pair a
        -b
    Pick.Of r
let afterPipe (a: int) (b: int) =
    let r =
        a
        |> pair b
        -b
    Pick.Of r
let spliced (f: Quotations.Expr<int -> int -> string>) (x: Quotations.Expr<int>) =
    Pick.Of <@ (%f)
                 %x
                 %x @>.Type.Name

module Reopened =
#if FAST
    open FastImpl
#endif
    open Late
#if FAST
    open FastImpl
#else
    open SlowImpl
#endif
    let again () = run 2

module Quoted =
    open Microsoft.FSharp.Quotations
    let typed (x: int) = Pick.Of(<@ x + 1 @>.Type.Name)
    let raw (x: int) = Pick.Of(<@@ x + 1 @@>.Type.Name)
    let filled (f: Expr<int -> int>) (x: Expr<int>) = Pick.Of(<@ (%f) %x @>.Type.IsValueType)
    let again (e: Expr<string>) = Pick.Of <@ %e @>.Raw.Type.Name
    let inner (e: Expr<int>) = <@ Pick.Of(%e) @>
    let innerRaw (e: Expr) : Expr<int> = <@ Pick.Named(count = (%%e : bool)) @>
