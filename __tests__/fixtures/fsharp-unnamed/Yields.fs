module Acme.Yields
type L() =
    member _.Yield(x: 'a) : 'a list = [x]
    member _.YieldFrom(x: 'a list) : 'a list = x
    member _.Zero() : 'a list = []
    member _.Delay(f: unit -> 'a list) : 'a list = f ()
    member _.Combine(a: 'a list, b: 'a list) : 'a list = a @ b
    member _.For(xs: seq<'a>, f: 'a -> 'b list) : 'b list = [ for x in xs do yield! f x ]
let l = L()
type Pick() =
    inherit L()
    member _.Run(x: 'a list) = x.Length
let pk = Pick()
type ViewBuilder(name: string) =
    member _.Yield(x: int) : string list = [string x]
    member _.Yield(x: string) : string list = [x]
    member _.Zero() : string list = []
    member _.Delay(f: unit -> string list) : string list = f ()
    member _.Combine(a: string list, b: string list) : string list = a @ b
    member _.Run(a: string list) = name :: a
let div = ViewBuilder "div"
let use_a1 () = l { 1 } // 3 6
let use_a2 () = l { 1; 2; 3 } // 3 6 7
let use_a3 (c: bool) = l { // 3 5 6 7
    1
    if c then 2
    3 }
let use_a4 () = l { // 3 6
    printfn "x"
    1 }
let use_a5 (xs: int list) = l { for x in xs -> x } // 3 6 8
let use_a6 (xs: int list) = l { for x in xs do yield x } // 3 6 8
let use_a7 (xs: int list) = l { // 3 4 6 7 8
    yield 1
    yield! xs
    for x in xs do
        yield x }
let use_a8 () = l { // 3 6 7
    let x = 1
    x
    x + 1 }
let use_a9 () = pk { 1; 2 } // 3 6 7 12
let use_b1 () = div { "a"; 1 } // 15 16 18 19 20
let use_b2 (c: bool) = div { // 15 16 18 19 20
    "a"
    match c with
    | true -> 1
    | false -> "x" }
let use_b3 (c: bool) = div { // 15 16 17 18 19 20
    yield "a"
    if c then yield 1 }
let use_b4 () = l { () } // 5 6
