module Order
type M() =
    member _.M(x: int) = __LINE__
    member _.M(x: string) = __LINE__
    member _.M(x: float) = __LINE__
    member _.L(x: float) = __LINE__
    member _.L(x: obj) = __LINE__
    member _.L1(x: int64) = __LINE__
    member _.L1(x: obj) = __LINE__
    member _.S1(x: string, ?n: int) = __LINE__
    member _.S1(x: obj) = __LINE__
    member _.S2(x: string, [<System.ParamArray>] n: obj[]) = __LINE__
    member _.S2(x: obj) = __LINE__
    member _.S3(x: string, [<System.Runtime.InteropServices.Out>] n: byref<int>) = __LINE__
    member _.S3(x: obj) = __LINE__
    member _.S4(x: 'T, y: string) = __LINE__
    member _.S4(x: string, y: obj) = __LINE__
    member _.S5(x: 'T) = __LINE__
    member _.S5(x: obj) = __LINE__
type An() = class end
type Ct() = inherit An()
type H() =
    member _.A(x: Ct, ?n: int) = __LINE__
    member _.A(x: An) = __LINE__
    member _.B(x: Ct, y: An) = __LINE__
    member _.B(x: 'T, y: Ct) = __LINE__
let use_sh () = let x = 1 in let x = "a" in M().M(x) // 4
let use_sh2 () = (fun (x: string) -> M().M(x)) "a" // 4
let use_cv () = M().M(string 1) // 4
let use_l0 () = M().L(1) // 6
let use_l () = let i = 1 in M().L(i) // 6
let use_l1 () = M().L1(1) // 8
let use_l1b () = let i = 1 in M().L1(i) // 8
let use_s1 () = M().S1("a") // 10
let use_s2 () = M().S2("a") // 12
let use_s3 () = M().S3("a") |> string // 14
let use_s4 () = M().S4("a", "b") // 16
let use_s5 () = M().S5("b") // 19
let use_a () = H().A(Ct()) // 23
let use_a2 () = H().A(An()) // 24
let use_b () = H().B(Ct(), Ct()) // 26
