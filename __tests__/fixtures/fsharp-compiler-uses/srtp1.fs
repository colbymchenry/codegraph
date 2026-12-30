module Fx.Srtp1

type ReadyAwaiter(value: int) =
    member _.GetResult() = value

type Ready(value: int) =
    member _.GetAwaiter() = ReadyAwaiter(value)

type Wrapped<'T> = { Inner: 'T }

[<Struct>]
type Held<'T> =
    val Inner: 'T
    new(inner) = { Inner = inner }

type Binder() =
    member inline _.Bind< ^TaskLike, 'R, ^Awaiter
        when ^TaskLike: (member GetAwaiter: unit -> ^Awaiter)
        and ^Awaiter: (member GetResult: unit -> 'R)>
        (task: ^TaskLike, continuation: 'R -> int) : int =
        continuation ((^Awaiter: (member GetResult: unit -> 'R) ((^TaskLike: (member GetAwaiter: unit -> ^Awaiter) task))))
    member inline _.Bind< ^TaskLike, 'R, ^Awaiter
        when ^TaskLike: (member GetAwaiter: unit -> ^Awaiter)
        and ^Awaiter: (member GetResult: unit -> 'R)>
        (wrapped: Wrapped< ^TaskLike >, continuation: 'R -> int) : int =
        continuation ((^Awaiter: (member GetResult: unit -> 'R) ((^TaskLike: (member GetAwaiter: unit -> ^Awaiter) wrapped.Inner))))
    member inline _.Bind< ^TaskLike, 'R, ^Awaiter
        when ^TaskLike: (member GetAwaiter: unit -> ^Awaiter)
        and ^Awaiter: (member GetResult: unit -> 'R)>
        (held: Held< ^TaskLike >, continuation: 'R -> int) : int =
        continuation ((^Awaiter: (member GetResult: unit -> 'R) ((^TaskLike: (member GetAwaiter: unit -> ^Awaiter) held.Inner))))
    member inline this.OfWrapped(wrapped: Wrapped<Ready>) : int = this.Bind(wrapped, (fun v -> v))
    member inline this.OfHeld(held: Held<Ready>) : int = this.Bind(held, (fun v -> v))
    member inline this.OfTask(task: Ready) : int = this.Bind(task, (fun v -> v))

type Sized =
    static member inline Of< ^T when ^T: (member Length: int)>(x: ^T) = (^T: (member Length: int) x)
    static member Of(x: obj) = -1

let ofText () = Sized.Of("text")
let ofArray () = Sized.Of([| 1 |])
let ofNumber () = Sized.Of(3)
let ofWrapped () = Sized.Of({ Inner = 1 })
