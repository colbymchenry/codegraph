module Gap7

[<Measure>] type cm
[<Measure>] type sec

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: float) = 3
    static member Of(x: int[]) = 4
    static member Of(x: int list) = 5
    static member Of(x: char) = 6
    static member Of(x: obj) = 7

type Units =
    static member Of(x: float<cm/sec>) = 1
    static member Of(x: float32</sec>) = 2
    static member Of(x: decimal<cm sec>) = 3
    static member Of(x: string) = 4

let lastOfArray (xs: int[]) = Pick.Of(xs.[^0])
let lastOfArrayBare (xs: int[]) = Pick.Of(xs[^0])
let tailOfArray (xs: int[]) = Pick.Of(xs.[1..^0])
let headOfArray (xs: int[]) = Pick.Of(xs.[..^1])
let fromEndOfArray (xs: int[]) = Pick.Of(xs.[^2..])
let middleOfArray (xs: int[]) = Pick.Of(xs[^2..^1])
let lastOfString (s: string) = Pick.Of(s.[^0])
let tailOfString (s: string) = Pick.Of(s.[1..^0])
let tailOfList (xs: int list) = Pick.Of(xs.[1..^0])
let lastOfList (xs: int list) = Pick.Of(xs.[^0])
let lastOfFloats (xs: float[]) = Pick.Of(xs.[^0])
let counted (xs: int[]) (n: int) = Pick.Of(xs.[^n])
let cell (m: int[,]) = Pick.Of(m.[^0, 0])
let row (m: int[,]) = Pick.Of(m.[^0, *])

let perSecond () = Units.Of(2.0f</sec>)
let slashed () = Units.Of(1.0<cm> * 2.0</sec>)
let slashedSpaced () = Units.Of(1.0<cm> * 2.0< / sec>)
let slashedType (x: float</sec>) = Units.Of(x * 1.0<cm>)
let slashedTwice (x: float<cm/sec/sec>) (t: float<sec>) = Units.Of(x * t)
let slashedBack (x: float</sec>) (t: float<sec>) = Pick.Of(x * t)
let slashedSquare (x: float</sec>) (t: float<sec^2>) = Pick.Of(x * x * t)
let timesBack (x: float<cm sec>) (y: float</sec>) = Pick.Of(x * y / 1.0<cm>)
let inferred x = Pick.Of(x * 1.0<cm>)
let inferredDivided x = Pick.Of(1.0<cm> / x)
