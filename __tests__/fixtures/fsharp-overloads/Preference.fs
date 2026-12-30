module Preference
type A1() =
    abstract Area : int -> string
    default _.Area scale = __LINE__
type B1() =
    inherit A1()
    override _.Area scale = __LINE__
type C1() =
    inherit B1()
    override _.Area scale = __LINE__
type A2() =
    member _.M(x: int) = __LINE__
type B2() =
    inherit A2()
type B2 with
    member _.M(x: int) = __LINE__
type G() =
    member _.P(x: 'T, y: string) = __LINE__
    member _.P(x: obj, y: obj) = __LINE__
    member _.Q(x: 'T) = __LINE__
    member _.Q(x: obj) = __LINE__
type Cur() =
    member _.F (a: int) (b: int) = __LINE__
    member _.Two(a: int, b: string) = __LINE__
    member _.Two(a: string, b: string) = __LINE__
    member _.T(a: int * string) = __LINE__
    member _.Opt(a: string, ?n: int) = __LINE__
    member _.Opt(a: string, n: obj) = __LINE__
    member _.Opt2(a: string, [<System.Runtime.InteropServices.Optional; System.Runtime.InteropServices.DefaultParameterValue(1)>] n: int) = __LINE__
    member _.Opt2(a: obj) = __LINE__
    member _.PA([<System.ParamArray>] xs: int[]) = __LINE__
    member _.PA(x: string) = __LINE__
    member _.PB(o: obj) = __LINE__
    member _.PB([<System.ParamArray>] xs: obj[]) = __LINE__
type Conv() =
    static member op_Implicit(x: Conv) : string = "a"
type TC() =
    member _.S(s: string) = __LINE__
    member _.S(s: int) = __LINE__
    member _.S(s: int64, z: int) = __LINE__
type Un() =
    member _.U() = __LINE__
    member _.U(x: int) = __LINE__
    member _.V(x: unit, y: int) = __LINE__
    member _.V(x: int) = __LINE__
    member _.W(x: 'T) = __LINE__
    member _.W(x: int, y: int) = __LINE__
type R() =
    member _.B(x: byref<int>) = __LINE__
    member _.B(x: int) = __LINE__
    member _.Try(k: string, [<System.Runtime.InteropServices.Out>] v: byref<int>) = __LINE__
    member _.Try(k: string, d: int) = __LINE__
type Col =
    | Red
    | Blue of int
    member _.K(c: Col) = __LINE__
    member _.K(c: Col list) = __LINE__
    member _.K(c: Col option) = __LINE__

let use_a1 () = A1().Area 2 // 4
let use_b1 () = B1().Area 2 // 7
let use_c1 () = C1().Area 2 // 10
let use_b2 () = B2().M(1) // 16
let use_p () = G().P("a", "b") // 18
let use_q () = G().Q("a") // 21
let use_q2 () = G().Q(box 1) // 21
let use_f () = Cur().F 1 2 // 23
let use_two () = Cur().Two(1, "a") // 24
let use_twoNamed () = Cur().Two(b = "a", a = 1) // 24
let use_tup () = let t = (1, "a") in Cur().T t // 26
let use_tup2 () = Cur().T(1, "a") // 26
let use_opt () = Cur().Opt("a") // 27
let use_opt1 () = Cur().Opt("a", 1) // 27
let use_opt2 () = Cur().Opt("a", n = 1) // 27
let use_opt3 () = Cur().Opt("a", ?n = None) // 27
let use_optAttr () = Cur().Opt2("a") // 29
let use_pa () = Cur().PA() // 31
let use_pa1 () = Cur().PA(1) // 31
let use_pa2 () = Cur().PA([|1|]) // 31
let use_pa3 () = Cur().PA("s") // 32
let use_pb () = Cur().PB(1) // 33
let use_pb2 () = Cur().PB(1, 2) // 34
let use_pb3 () = Cur().PB([|box 1|]) // 34
let use_conv () = TC().S(Conv()) // 38
let use_u () = Un().U() // 42
let use_v () = Un().V((), 1) // 44
let use_w () = Un().W(()) // 46
let use_w3 () = Un().W((1, 2)) // 46
let use_br () = let mutable x = 1 in R().B(&x) // 49
let use_br2 () = let x = ref 1 in R().B(x) // 49
let use_br3 () = R().B 1 // 50
let use_try () = R().Try("a") |> fst // 51
let use_try1 () = R().Try("a", 1) // 52
let use_k () = Red.K(Red) // 56
let use_k1 () = Red.K(Blue 1) // 56
let use_k2 () = Red.K([Red]) // 57
let use_k3 () = Red.K(Some Red) // 58
let use_k4 () = Red.K [Red] // 57
