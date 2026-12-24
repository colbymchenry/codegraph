module Members
open System
open System.Runtime.InteropServices
type IPush = abstract Push: int -> string
type IPush2 =
    inherit IPush
    abstract Push: string -> string
type P1() =
    interface IPush2 with
        member _.Push(x: string) = __LINE__
    interface IPush with
        member _.Push(x: int) = __LINE__
type Tm() =
    member _.K(a: int, ?b: int, ?c: string) = __LINE__
    member _.K(a: string, ?b: int) = __LINE__
    member _.K(a: int, b: string) = __LINE__
    member _.Pc(fmt: string, [<ParamArray>] args: obj[]) = __LINE__
    member _.Pc(fmt: string, a: obj) = __LINE__
    member _.Pc(p: Tm, fmt: string, [<ParamArray>] args: obj[]) = __LINE__
    member _.Set() = Tm()
    member val Size = 0 with get, set
    static member Mk(a: int) = Tm()
    static member Mk(a: string, b: int) = Tm()
    member _.Tup(x: int, y: int) = __LINE__
    member _.Tup(t: string) = __LINE__
    member _.Cr (a: int) (b: string) = __LINE__
    member _.Gen(x: list<int>) = __LINE__
    member _.Gen(x: list<string>) = __LINE__
    member _.Gen(x: int) = __LINE__
    member _.Rf(x: Ref<int>) = __LINE__
    member _.Rf(x: int) = __LINE__
    member _.Dt(x: DateTime) = __LINE__
    member _.Dt(x: TimeSpan) = __LINE__
    member _.Ca(x: int, [<System.Runtime.CompilerServices.CallerLineNumber; Optional; DefaultParameterValue(0)>] line: int) = __LINE__
    member _.Ca(x: obj) = __LINE__
    member _.Nu(x: string) = __LINE__
    member _.Nu(x: int) = __LINE__
[<AbstractClass>]
type Ab() =
    abstract Do: int -> string
    abstract Do: string -> string
    default _.Do(x: string) = __LINE__
type Ac() =
    inherit Ab()
    override _.Do(x: int) = __LINE__
type Ad() =
    inherit Ac()
    override _.Do(x: string) = __LINE__
type Gb<'T>() =
    abstract Go: 'T -> string
    default _.Go(x: 'T) = __LINE__
type Gc() =
    inherit Gb<int>()
    override _.Go(x: int) = __LINE__
type Gd() =
    inherit Gb<int>()
    member _.Go(x: string) = __LINE__
type Ge() =
    inherit Gd()
    override _.Go(x: int) = __LINE__
type Tree =
    | Leaf
    | Node of left: Tree * v: int * right: Tree
    static member Wr(t: Tree) = __LINE__
    static member Wr(t: int) = __LINE__
module ExA =
    type Tm with
        member _.Ext(x: int) = __LINE__
        member _.Dt(x: int) = __LINE__
        member _.Rf(x: int) = __LINE__
module ExB =
    type Tm with
        member _.Ext(x: int) = __LINE__
        member _.Ext(x: string) = __LINE__
module Generic =
    type Nest() =
        member _.Z(x: 'a) = __LINE__
        member _.Z(x: 'a list) = __LINE__
        member _.Z(x: 'a, y: 'a) = __LINE__
        member _.Cn<'a when 'a :> IDisposable>(x: 'a) = __LINE__
        member _.Cn(x: string) = __LINE__
open ExB
open ExA

let use_k1 () = Tm().K(1) // 14
let use_k2 () = Tm().K("a") // 15
let use_k3 () = Tm().K(1, "a") // 16
let use_k4 () = Tm().K(1, 2) // 14
let use_k5 () = Tm().K(1, c = "a") // 14
let use_k6 () = Tm().K("a", b = 2) // 15
let use_k7 () = Tm().K(a = "a") // 15
let use_k8 () = Tm().K(1, 2, "a") // 14
let use_pc () = Tm().Pc("a", 1, 2) // 17
let use_pc1 () = Tm().Pc("a", 1) // 18
let use_pc0 () = Tm().Pc("a") // 17
let use_pc2 () = Tm().Pc(Tm(), "a", 1) // 19
let use_tup1 () = Tm().Tup(1, 2) // 24
let use_cr () = Tm().Cr 1 "a" // 26
let use_gen () = Tm().Gen([1]) // 27
let use_gen2 () = Tm().Gen(["a"]) // 28
let use_gen3 () = Tm().Gen(1) // 29
let use_rf () = let r = ref 1 in Tm().Rf(r) // 30
let use_rf1 () = Tm().Rf(1) // 31
let use_dt () = Tm().Dt(DateTime.Now) // 32
let use_dt2 () = Tm().Dt(TimeSpan.Zero) // 33
let use_dt3 () = Tm().Dt(1) // 69
let use_ca () = Tm().Ca(1) // 34
let use_nu () = Tm().Nu(null) // 36
let use_do1 () = Ad().Do(1) // 45
let use_do2 () = Ad().Do("a") // 48
let use_do3 () = Ac().Do("a") // 42
let use_go1 () = Gc().Go(1) // 54
let use_go2 () = Gd().Go(1) // 51
let use_go3 () = Gd().Go("a") // 57
let use_go4 () = Ge().Go(1) // 60
let use_go5 () = Ge().Go("a") // 57
let use_wr () = match Node(Leaf, 1, Leaf) with Node(l, v, r) -> Tree.Wr(v) | Leaf -> "" // 65
let use_wr2 () = match Node(Leaf, 1, Leaf) with Node(l, v, r) -> Tree.Wr(l) | Leaf -> "" // 64
let use_wr3 () = match Node(Leaf, 1, Leaf) with Node(v = q) -> Tree.Wr(q) | Leaf -> "" // 65
let use_wr4 () = Tree.Wr Leaf // 64
let use_ext () = Tm().Ext(1) // 68
let use_ext2 () = Tm().Ext("a") // 74
let use_extrf () = Tm().Rf(3) // 31
let use_z () = Generic.Nest().Z(1) // 77
let use_z2 () = Generic.Nest().Z(1, 2) // 79
let use_z3 () = Generic.Nest().Z((1, 2)) // 77
let use_cn () = Generic.Nest().Cn("a") // 81
let use_cn1 () = Generic.Nest().Cn(new IO.MemoryStream()) // 80
