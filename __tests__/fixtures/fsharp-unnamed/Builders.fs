module Acme.Builders
type M<'T> = { Get: unit -> 'T }
let m x = { Get = fun () -> x }
type Full() =
    member _.Bind(o: M<'a>, f: 'a -> M<'b>) : M<'b> = f (o.Get ())
    member _.Return(x: 'a) : M<'a> = m x
    member _.ReturnFrom(x: M<'a>) : M<'a> = x
    member _.Zero() : M<unit> = m ()
    member _.Delay(f: unit -> M<'a>) : M<'a> = { Get = fun () -> (f ()).Get () }
    member _.Run(x: M<'a>) : M<'a> = x
    member _.Combine(a: M<unit>, b: M<'a>) : M<'a> = b
    member _.For(xs: seq<'a>, f: 'a -> M<unit>) : M<unit> = m ()
    member _.While(g: unit -> bool, b: M<unit>) : M<unit> = m ()
    member _.Using(r: #System.IDisposable, f: _ -> M<'b>) : M<'b> = f r
    member _.TryWith(b: M<'a>, h: exn -> M<'a>) : M<'a> = b
    member _.TryFinally(b: M<'a>, h: unit -> unit) : M<'a> = b
let full = Full()
type Log() =
    member _.Write(s: string) = ()
let log = Log()
let use_a1 (o: M<int>) = full { // 5 6 9 10
    let! x = o
    return x }
let use_a2 (o: M<unit>) = full { // 5 6 9 10
    do! o
    return 1 }
let use_a3 (o: M<unit>) = full { // 5 6 9 10
    do! o }
let use_a4 (c: bool) = full { // 6 8 9 10 11
    if c then printfn "x"
    return 1 }
let use_a5 (c: bool) (o: M<unit>) = full { // 5 6 8 9 10 11
    if c then do! o
    return 1 }
let use_a6 (c: bool) = full { // 6 9 10
    if c then return 1 else return 2 }
let use_a7 (xs: int list) = full { // 8 9 10 12
    for x in xs do
        printfn "%d" x }
let use_a8 (xs: int list) (o: M<unit>) = full { // 5 6 9 10 11 12
    for x in xs do
        do! o
    return xs.Length }
let use_a9 (o: M<unit>) = full { // 6 8 9 10 11 13
    let mutable i = 0
    while i < 3 do
        i <- i + 1
    return i }
let use_b1 (o: M<System.IO.Stream>) = full { // 5 6 9 10 14
    use! s = o
    return s.Length }
let use_b2 (o: unit -> System.IO.MemoryStream) = full { // 6 9 10 14
    use s = o ()
    return s.Length }
let use_b3 (o: M<int>) = full { // 6 7 9 10 15
    try
        return! o
    with e ->
        return 0 }
let use_b4 (o: M<int>) = full { // 7 9 10 16 19
    try
        return! o
    finally
        log.Write "x" }
let use_b5 (o: M<int option>) = full { // 5 6 9 10
    match! o with
    | Some x -> return x
    | None -> return 0 }
let use_b6 (o: int option) = full { // 6 9 10
    match o with
    | Some x -> return x
    | None -> return 0 }
let use_b7 () = full { // 8 9 10 19
    log.Write "x" }
let use_b8 (o: int option) = full { // 6 8 9 10 11 19
    match o with
    | Some x -> log.Write "x"
    | None -> ()
    return 0 }
let use_b9 () = full { // 6 9 10 19
    log.Write "x"
    let y = 1
    log.Write "y"
    return y }
let use_c1 (n: int) = full { // 6 8 9 10 11 12 19
    for i = 1 to n do
        log.Write "x"
    return n }
let use_c2 (o: M<int>) = full { // 5 6 7 9 10
    let! x = o
    let! y = full {
        let! z = o
        return z + x }
    return! full { return y } }
let use_c3 (o: M<bool>) = full { // 5 6 8 9 10 11 13 19
    while! o do
        log.Write "x"
    return 1 }
let use_c4 (o: M<int>) = full { // 5 6 7 9 10
    let! x = o
    if x > 1 then
        let! y = o
        return y
    else
        return! o }
let use_c5 (o: M<Log>) = full { // 5 6 9 10 19
    let! l = o
    l.Write "x"
    return l }
