module Overrides
type Id = int
type An() = class end
type Rn = An
type Rdr<'a>(v: 'a) = member _.V = v
type Ub() =
    member _.Bind(r: Rdr<'a>, f: 'a -> 'b) = f r.V
    member _.Return x = x
type Op() =
    member _.Item with get (i: int) = "x"
type Open() =
    inherit System.Exception()
    member _.Rn(id: Rn) = __LINE__
    member _.Num(s: int) = __LINE__
    member _.Byt(s: byte) = __LINE__
    member _.Str(s: string) = __LINE__
    member _.Opt(s: int option) = __LINE__
    member _.Dl(s: System.Func<int,int>) = __LINE__
    member this.Self(id: Id) = __LINE__
    member this.CallSelf(x: int) = this.Self x
type S0() =
    abstract Draw : float -> string
    default _.Draw k = __LINE__
type S1() =
    inherit S0()
    override _.Draw k = __LINE__
type S2() =
    inherit S1()
    override _.Draw k = __LINE__
type S3() =
    inherit S2()
    override this.Draw k = __LINE__
type Bs() =
    member _.N(x) = __LINE__ + string (x + 1)
type Ds() =
    inherit Bs()
    member _.N(x) = __LINE__ + string (x + 2)
type Bt() =
    member _.N(x: int) = __LINE__
type Dt() =
    inherit Bt()
type Dt with
    member _.N(x: int) = __LINE__
    member _.N(x: string) = __LINE__
type Lg() =
    member _.Log(m: string, ?level: int) = __LINE__
    member _.Log(m: obj) = __LINE__
    member _.Log2(m: string, [<System.ParamArray>] a: obj[]) = __LINE__
    member _.Log2(m: obj) = __LINE__
    member _.Log3(e: exn, ?level: int) = __LINE__
    member _.Log3(m: obj) = __LINE__
    member _.F(a: float) = __LINE__
    member _.F(a: 'T) = __LINE__
    member _.F2(a: int64) = __LINE__
    member _.F2(a: float) = __LINE__
    member _.F2(a: string) = __LINE__
    member _.F3(a: int64) = __LINE__
    member _.F3(a: int64, ?b: int) = __LINE__
    member _.F4(a: int64) = __LINE__
    member _.F4(a: System.IComparable) = __LINE__
    member _.F5(a: string) = __LINE__
    member _.F5(a: 'T) = __LINE__
    member _.F6(a: obj, b: string) = __LINE__
    member _.F6(a: string, b: obj) = __LINE__
    member _.F6(a: string, b: string, ?c: int) = __LINE__
type Mo() =
    static member Of(x: int) = __LINE__
    member _.Of(x: string) = __LINE__
let use_rn () = Open().Rn(An()) // 13
let use_let () = Ub() { let! x = Rdr(1) in return Open().Num(x) } // 14
let use_let2 () = Ub() { let! x = Rdr("a") in return Open().Str(x) } // 16
let use_byt () = Open().Byt('a'B) // 15
let use_idx () = let a = Op() in Open().Str(a[0]) // 16
let use_d1 () = S1().Draw 1.0 // 26
let use_d2 () = S2().Draw 1.0 // 29
let use_d3 () = S3().Draw 1.0 // 32
let use_dt () = Dt().N(1) // 43
let use_dt2 () = Dt().N("a") // 44
let use_lg () = Lg().Log("a") // 46
let use_lgx () = Lg().Log("a", 1) // 46
let use_lgi () = Lg().Log(1) // 47
let use_lg2 () = Lg().Log2("a") // 48
let use_lg3 () = Lg().Log3(exn "a") // 50
let use_f () = Lg().F(1) // 52
let use_f3 () = Lg().F3(1) // 57
let use_f4 () = Lg().F4(1) // 59
let use_f5 () = Lg().F5("a") // 61
let use_f6 () = Lg().F6("a", "b") // 65
let use_of () = Mo.Of(1) // 67
let use_of2 () = Mo().Of("a") // 68
