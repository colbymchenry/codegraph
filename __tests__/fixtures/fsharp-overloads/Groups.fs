module Groups
module M1 =
    type Tok() = class end
    type Bas() =
        member _.Q(t: Tok) = __LINE__
module M2 =
    type Tok() = class end
    type Der() =
        inherit M1.Bas()
        member _.Q(t: Tok) = __LINE__
type Cd() =
#if NOPE
    member _.V(x: int) = __LINE__
#else
    member _.V(x: int) = __LINE__
#endif
    member _.V(x: string) = __LINE__
type Sh() =
    member _.S(x: int) = __LINE__
    member _.S(x: string) = __LINE__
    member this.In(x: string) = (let x = 1 in this.S x)
type Fl = Fl of string | Num of int
    with
    member this.T(x: Fl) = __LINE__
    member this.T(x: string) = __LINE__
module ``My Mod`` =
    let helper x = __LINE__
    type T() =
        static member Go(x: int) = __LINE__
        static member Go(x: string) = __LINE__
[<System.Runtime.CompilerServices.Extension>]
type Exs =
    [<System.Runtime.CompilerServices.Extension>]
    static member Ze(s: Sh, x: int) = __LINE__
    [<System.Runtime.CompilerServices.Extension>]
    static member S(s: Sh, x: float) = __LINE__
type IA = abstract Run: int -> string
type IB = abstract Run: string -> string
type Both() =
    interface IA with
        member _.Run(x) = __LINE__
    interface IB with
        member _.Run(x) = __LINE__
    member _.Run(x: float) = __LINE__
type Rcv = { F: int -> string; G: string }
type Curr() =
    member _.C (a: int) (b: string) = __LINE__
    member _.T(a: int, b: string) = __LINE__
    member _.T(a: int * string, c: int) = __LINE__
    member _.X(a: int) = __LINE__
    member _.X(a: 'T list) = __LINE__
    member _.X() = __LINE__
let use_q () = M2.Der().Q(M1.Tok()) // 5
let use_q2 () = M2.Der().Q(M2.Tok()) // 10
let use_v () = Cd().V(1) // 15 13
let use_v2 () = Cd().V("a") // 17
let use_t () = Num(1).T(Fl "a") // 24
let use_t1 () = Num(1).T("a") // 25
let use_my () = ``My Mod``.helper 1 // 27
let use_my1 () = ``My Mod``.T.Go("a") // 30
let use_run () = Both().Run(1.0) // 44
let use_c () = Curr().C 1 "a" // 47
let use_tt () = Curr().T((1, "a"), 2) // 49
let use_tt1 () = Curr().T(1, "a") // 48
let use_x () = Curr().X() // 52
let use_x1 () = Curr().X 1 // 50
let use_x2 () = Curr().X [1] // 51
