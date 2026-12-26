module Arguments
type Id = int
type Name = string
[<Measure>] type kg
type E = | X = 0 | Y = 1
[<Struct>] type Sv = { V: int }
type Rc = { Num: int; Txt: string; Fn: int -> string }
type M() =
    member _.M(x: int) = __LINE__
    member _.M(x: string) = __LINE__
    member _.M(x: float) = __LINE__
    member _.M(x: bool) = __LINE__
    member _.M(x: Sv) = __LINE__
    member _.M(x: E) = __LINE__
    member _.M(x: char) = __LINE__
    member _.M(x: int -> string) = __LINE__
    member _.Al(x: Id) = __LINE__
    member _.Al(x: Name) = __LINE__
    member _.Kg(x: float<kg>) = __LINE__
    member _.Kg(x: int) = __LINE__
    member _.Kg(x: string) = __LINE__
type Op() =
    static member (+) (a: Op, b: Op) = "s"
    static member (~-) (a: Op) = "neg"
    static member (*) (a: Op, b: int) = 2
    member _.Item with get (i: int) = "x"
type Hx() =
    static member S(x: int) = __LINE__
    static member S(x: string) = __LINE__
    member _.I(x: int) = __LINE__
    member _.I(x: string) = __LINE__
    member this.In(x: int) = this.I(x)
type Base() =
    member _.H(x: int) = __LINE__
    member _.H(x: string) = __LINE__
    member _.H(x: obj) = __LINE__
type Derived() =
    inherit Base()
    member _.H(x: int64) = __LINE__
type Derived2() =
    inherit Derived()
    member _.H(x: obj) = __LINE__
type Bx<'T>() =
    member _.P(x: 'T) = __LINE__
    member _.P(x: string) = __LINE__
    member _.P(x: 'T, y: int) = __LINE__
type Animal() = class end
type Cat() = inherit Animal()
type IW = abstract W: int -> string
type Wm() =
    member _.W(x: Animal) = __LINE__
    member _.W(x: Cat) = __LINE__
    member _.Arr(x: Animal[]) = __LINE__
    member _.Arr(x: Cat[]) = __LINE__
    member _.Arr(x: obj) = __LINE__
    member _.L(x: int64) = __LINE__
    member _.L(x: float) = __LINE__
    member _.L2(x: float) = __LINE__
    member _.L2(x: obj) = __LINE__
    member _.G<'a>(x: 'a, y: int) = __LINE__
    member _.G(x: string, y: obj) = __LINE__
    member _.N(x: System.Nullable<int>) = __LINE__
    member _.N(x: string) = __LINE__
    member _.F(f: System.Func<int, int>) = __LINE__
    member _.F(f: System.Action<int>) = __LINE__
    member _.F(x: int) = __LINE__
let mkInt () = 1
let mkStr (x: int) = "a"
let rcv = { Num = 1; Txt = "a"; Fn = fun _ -> "" }
let (|>>) (a: int) (b: int) = "s"

let use_lit () = M().M(1) // 9
let use_add () = M().M(1 + 2) // 9
let use_adds () = M().M("a" + "b") // 10
let use_cmp () = M().M(1 = 2) // 12
let use_cmp2 () = M().M((1 = 2)) // 12
let use_lt () = M().M(1 < 2) // 12
let use_app () = M().M(mkStr 1) // 10
let use_unitapp () = M().M(mkInt ()) // 9
let use_field () = M().M(rcv.Txt) // 10
let use_field2 () = M().M(rcv.Num) // 9
let use_fn () = M().M(mkStr) // 16
let use_fnf () = M().M(rcv.Fn) // 16
let use_opadd () = let a = Op() in M().M(a + a) // 10
let use_opmul () = let a = Op() in M().M(a * 2) // 9
let use_opcust () = M().M(1 |>> 2) // 10
let use_len () = M().M("abc".Length) // 9
let use_idx () = M().M("abc".[0]) // 15
let use_opidx () = let a = Op() in M().M(a.[0]) // 10
let use_opidx2 () = let a = Op() in M().M(a[0]) // 10
let use_enum () = M().M(E.X) // 14
let use_shadow () = let x = 1 in let x = "a" in M().M(x) // 10
let use_shadow2 () = let x = 1 in (fun (x: string) -> M().M(x)) "a" // 10
let use_shadow3 () = let mkInt = "a" in M().M(mkInt) // 10
let use_shadow4 () = let x = "a" in match 1 with x -> M().M(x) // 9
let use_if () = M().M(if true then "a" else "b") // 10
let use_conv () = M().M(string 1) // 10
let use_conv2 () = M().M(float 1) // 11
let use_conv3 () = M().M(int "1") // 9
let use_for () = let mutable r = "" in (for x in ["a"] do r <- M().M(x)); r // 10
let use_for2 () = let mutable r = "" in (for x = 1 to 1 do r <- M().M(x)); r // 9
let use_rec () = M().M({ V = 1 }) // 13
let use_pipearg () = M().M(1 |> mkStr) // 10
let use_not () = M().M(not true) // 12
let use_lam () = M().M(fun (x: int) -> "a") // 16
let use_ann () = M().M((1 : int)) // 9
let use_neg () = let n = 2.0 in M().M(-n) // 11
let use_negi () = M().M(-1) // 9
let use_al () = M().Al(1) // 17
let use_al2 () = M().Al("a") // 18
let use_kg () = M().Kg(1.0<kg>) // 19
let use_dot () = M().M(System.String.Empty) // 10
let use_dot2 () = M().M(System.Int32.Parse("1")) // 9
let use_pct () = M().M(5 % 2) // 9
let use_fmt () = M().M(sprintf "%d" 1) // 10
let use_interp () = M().M($"a{1}") // 10
let use_and () = M().M(true && false) // 12
let use_sta () = Hx.S(1) // 28
let use_sta2 () = Hx.S "a" // 29
let use_h1 () = Derived().H(1) // 34
let use_h2 () = Derived().H("a") // 35
let use_h3 () = Derived().H(1L) // 39
let use_h4 () = Derived2().H("a") // 35
let use_h5 () = Derived2().H(1.0) // 42
let use_h6 () = Derived2().H(box 1) // 42
let use_bx () = Bx<int>().P(1) // 44
let use_bx2 () = Bx<int>().P("a") // 45
let use_bx3 () = Bx<int>().P(1, 2) // 46
let use_cat () = Wm().W(Cat()) // 52
let use_cat2 () = Wm().W(Cat() :> Animal) // 51
let use_cat3 () = let c : Animal = Cat() in Wm().W(c) // 51
let use_arr () = Wm().Arr([|Cat()|]) // 54
let use_l2 () = Wm().L2(1) // 58
let use_g () = Wm().G("a", 1) // 60
let use_n () = Wm().N(1) // 62
let use_n2 () = Wm().N("a") // 63
let use_f () = Wm().F(fun x -> x + 1) // 64
let use_f1 () = Wm().F(1) // 66
let use_f2 () = Wm().F(mkInt()) // 66
let use_f3 () = Wm().F(id) // 64
