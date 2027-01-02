module Gap6

open Microsoft.FSharp.Data.UnitSystems.SI.UnitSymbols

[<Measure>] type cm
[<Measure>] type sec
[<Measure>] type gram
[<Measure>] type dyn = gram cm / sec^2
[<Measure>] type sqcm = cm^2

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: float) = 3
    static member Of(x: int64) = 4
    static member Of(x: decimal) = 5
    static member Of(x: float32) = 6
    static member Of(x: obj) = 7

type Units =
    static member Of(x: float<cm/sec>) = 1
    static member Of(x: int<cm>) = 2
    static member Of(x: decimal<gram>) = 3
    static member Of(x: float32<sqcm>) = 4
    static member Of(x: string) = 5

let product (d: float<cm>) (t: float<sec>) = Pick.Of(d / t * t)
let ratio (d: float<cm>) (e: float<cm>) = Pick.Of(d / e)
let sum (d: float<cm>) (e: float<cm>) = Pick.Of(d + e)
let difference (d: float<cm>) (e: float<cm>) = Pick.Of((d - e) / e)
let literal () = Pick.Of(2.0<cm>)
let literalNone () = Pick.Of(2.0<1>)
let literalInt () = Pick.Of(2<cm>)
let literalRatio () = Pick.Of(6.0<cm> / 3.0<cm>)
let scaled (d: float<cm>) = Pick.Of(d * 2.0)
let scaledBack (d: float<cm>) = Pick.Of(2.0 / d * d)
let stripped (d: float<cm>) = Pick.Of(float d)
let strippedInt (n: int<cm>) = Pick.Of(int n)
let converted (n: int<cm>) = Pick.Of(float n)
let speed (d: float<cm>) (t: float<sec>) = Units.Of(d / t)
let count (n: int<cm>) = Units.Of(n * 2)
let weight (w: decimal<gram>) = Units.Of(w + 1.0M<gram>)
let area (side: float32<cm>) = Units.Of(side * side)
let force (f: float<dyn>) (a: float<cm/sec^2>) = Pick.Of(f / a / 1.0<gram>)
let root (a: float<sqcm>) (d: float<cm>) = Pick.Of(sqrt a / d)
let rootKept (a: float<sqcm>) = Pick.Of(sqrt a)
let negated (d: float<cm>) = Pick.Of(-d)
let negatedRatio (d: float<cm>) = Pick.Of(-d / d)
let absolute (d: float<cm>) = Pick.Of(abs d / d)
let angle (d: float<cm>) (e: float<cm>) = Pick.Of(atan2 d e)
let remainder (d: float<cm>) (e: float<cm>) = Pick.Of(d % e / e)
let given (x: float) = Pick.Of(LanguagePrimitives.FloatWithMeasure<cm> x)
let givenBack (x: float) = Pick.Of(LanguagePrimitives.FloatWithMeasure<cm> x / 1.0<cm>)
let totalled (ds: float<cm> list) = Pick.Of(List.sum ds)
let totalledRatio (ds: float<cm> list) = Pick.Of(List.sum ds / 1.0<cm>)
let cancelled (d: float<cm>) = Pick.Of(d * d * d / (d * d) / d)
let juxtaposed (f: float<gram cm>) (g: float<cm gram>) = Pick.Of(f / g)
let starred (f: float<gram * cm>) (g: float<cm gram>) = Pick.Of(f / g)
let inverse (f: float<1/sec>) = Units.Of(1.0<cm> * f)
let inverseLiteral (t: float<sec>) = Units.Of(1.0<cm> * (1.0 / t))
let slashed () = Units.Of(1.0<cm> * 2.0</sec>)
let powered (a: float<cm^2>) = Pick.Of(a / 1.0<cm> / 1.0<cm>)
let poweredNegative (f: float<sec^-1>) (t: float<sec>) = Pick.Of(f * t)
let poweredRational (r: float<cm^(1/2)>) = Pick.Of(r * r / 1.0<cm>)
let grouped (v: float<(cm/sec)^2>) (w: float<cm/sec>) = Pick.Of(v / w / w)
let chained (a: float<cm/sec/sec>) (t: float<sec>) = Units.Of(a * t)
let longs (n: int64<cm>) = Pick.Of(n / 1L<cm>)
let longsKept (n: int64<cm>) = Pick.Of(n)
let decimals (w: decimal<gram>) = Pick.Of(w / 1.0M<gram>)
let singles (x: float32<cm>) = Pick.Of(x / 1.0f<cm>)
let metres (d: float<m>) (t: float<s>) = Pick.Of(d / t * t / 1.0<m>)
let newtons (f: float<N>) (a: float<m/s^2>) = Pick.Of(f / a / 1.0<kg>)
let hertz (f: float<Hz>) (t: float<s>) = Pick.Of(f * t)
let bound () =
    let d = 3.0<cm>
    let t = 2.0<sec>
    let v = d / t
    Units.Of v + Pick.Of(v * t / d)
let generic (x: float<'u>) (y: float<'u>) = Pick.Of(x / y)
let genericKept (x: float<'u>) = Pick.Of x
let inferred x = Pick.Of(x * 1.0<cm>)
let applied (f: float<cm> -> float<sec>) (d: float<cm>) = Pick.Of(d / f d * 1.0<sec> / 1.0<cm>)
let compared (d: float<cm>) (e: float<cm>) = Pick.Of(if d > e then d / e else e / d)
let summed (ds: float<cm>[]) = Pick.Of(Array.sumBy (fun d -> d / 1.0<cm>) ds)
let averaged (ds: float<cm> list) = Pick.Of(List.average ds / 1.0<cm>)
let maxed (d: float<cm>) (e: float<cm>) = Pick.Of(max d e / min d e)
