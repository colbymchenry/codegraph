module Fx.Conv2

type Base() = class end
type Derived() =
    inherit Base()

type Wrapped<'T>(value: 'T) =
    member _.Value = value
    static member op_Implicit(value: 'T) : Wrapped<'T> = Wrapped(value)

type OfBase(value: Base) =
    member _.Value = value
    static member op_Implicit(value: Base) : OfBase = OfBase(value)

type Taker =
    static member Opt(x: int option) = 1
    static member Opt(x: obj) = 2
    static member VOpt(x: int voption) = 1
    static member VOpt(x: obj) = 2
    static member Known(x: Wrapped<int>) = 1
    static member Known(x: obj) = 2
    static member Open(x: Wrapped<'a>) = 1
    static member Open(x: obj) = 2
    static member Settled(y: 'a, x: Wrapped<'a>) = 1
    static member Settled(y: obj, x: obj) = 2
    static member Exact(x: OfBase) = 1
    static member Exact(x: obj) = 2
    static member Nullable(x: System.Nullable<'a>) = 1
    static member Nullable(x: obj) = 2

let opt () = Taker.Opt(3)
let vopt () = Taker.VOpt(3)
let known () = Taker.Known(3)
let opened () = Taker.Open(3)
let settled () = Taker.Settled(1, 3)
let exact () = Taker.Exact(Base())
let derived () = Taker.Exact(Derived())
let nullable () = Taker.Nullable(3)
