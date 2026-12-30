module Use

type Two() =
    member _.Count = 4
type Pair() =
    member _.Count = 6
type Join() =
    static member With(_: int, _: string) = Two()
    static member With(_: int * string) = Pair()
    member _.On(_: int, _: string) = Two()
    member _.On(_: int * string) = Pair()
    static member None() = Two()
    member _.Bare() = Two()
type Sink() =
    member _.Take(_: Two) = 15
    member _.Take(_: Pair) = 16

/// What the types of a call are required to have is given what is written in its own parentheses, or without any.
let inline bare (j: ^j) a b = (^j: (static member With: int * string -> _) a, b)
let inline two (j: ^j) a b = (^j: (static member With: int * string -> _) (a, b))
let inline pair (j: ^j) a b = (^j: (static member With: (int * string) -> _) ((a, b)))
let inline pairNamed (j: ^j) (p: int * string) = (^j: (static member With: (int * string) -> _) p)
let inline onBare (j: ^j) a b = (^j: (member On: int * string -> _) j, a, b)
let inline onTwo (j: ^j) a b = (^j: (member On: int * string -> _) (j, a, b))
let inline onPair (j: ^j) a b = (^j: (member On: (int * string) -> _) (j, (a, b)))
let inline onPairNamed (j: ^j) (p: int * string) = (^j: (member On: (int * string) -> _) (j, p))
let inline none (j: ^j) = (^j: (static member None: unit -> _) ())
let inline onNone (j: ^j) = (^j: (member Bare: unit -> _) j)
let inline onNoneIn (j: ^j) = (^j: (member Bare: unit -> _) (j))

let use_bare (s: Sink) (j: Join) = s.Take(bare j 1 "a") // 15
let use_two (s: Sink) (j: Join) = s.Take(two j 1 "a") // 15
let use_pair (s: Sink) (j: Join) = s.Take(pair j 1 "a") // 16
let use_pairNamed (s: Sink) (j: Join) = s.Take(pairNamed j (1, "a")) // 16
let use_onBare (s: Sink) (j: Join) = s.Take(onBare j 1 "a") // 15
let use_onTwo (s: Sink) (j: Join) = s.Take(onTwo j 1 "a") // 15
let use_onPair (s: Sink) (j: Join) = s.Take(onPair j 1 "a") // 16
let use_onPairNamed (s: Sink) (j: Join) = s.Take(onPairNamed j (1, "a")) // 16
let use_none (s: Sink) (j: Join) = s.Take(none j) // 15
let use_onNone (s: Sink) (j: Join) = s.Take(onNone j) // 15
let use_onNoneIn (s: Sink) (j: Join) = s.Take(onNoneIn j) // 15
