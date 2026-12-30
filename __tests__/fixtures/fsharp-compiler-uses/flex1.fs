module Fx.Flex1

type Builder() =
    member inline _.Source(s: #seq<'value>) : #seq<'value> = s
    member inline _.Source(result: Result<'ok, 'error>) : Async<Result<'ok, 'error>> = async.Return result
    member inline this.Source(result: Choice<'ok, 'error>) : Async<Result<'ok, 'error>> =
        this.Source(
            match result with
            | Choice1Of2 x -> Ok x
            | Choice2Of2 e -> Error e
        )
    member inline this.Source(optional: 'ok option) : Async<Result<'ok, string>> =
        this.Source(
            match optional with
            | Some x -> Ok x
            | None -> Error "none"
        )

type Sink =
    static member Take(x: #seq<'v>) = 1
    static member Take(x: int list) = 2
    static member Take(x: obj) = 3
    static member Held<'T when 'T :> System.IDisposable>(x: 'T) = 1
    static member Held(x: string) = 2
    static member Ordered<'T when 'T :> System.IComparable<'T>>(x: 'T) = 1
    static member Ordered(x: obj) = 2
    static member Both<'T, 'U when 'T :> seq<'U> and 'U :> System.IDisposable>(x: 'T) = 1
    static member Both(x: obj) = 2

let builder = Builder()
let viaList () = builder.Source([ 1; 2 ])
let viaArray () = builder.Source([| 1; 2 |])
let viaOption () = builder.Source(Some [ 1 ])
let viaResult (r: Result<int, string>) = builder.Source(r)
let viaChoice (c: Choice<int, string>) = builder.Source(c)
let list () = Sink.Take([ 1 ])
let array () = Sink.Take([| 1 |])
let text () = Sink.Take("s")
let held (s: System.IO.Stream) = Sink.Held(s)
let heldText () = Sink.Held("s")
let ordered () = Sink.Ordered(3)
let unordered () = Sink.Ordered(obj())
let both (xs: System.IO.Stream list) = Sink.Both(xs)
let neither () = Sink.Both([ 1 ])
