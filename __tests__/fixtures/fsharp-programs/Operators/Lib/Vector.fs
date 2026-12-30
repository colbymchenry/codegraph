module Maths.Vector

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s
    static member Write(f: float) = ignore f

type Vector =
    { X: float; Y: float }
    static member (+)(a: Vector, b: Vector) = { X = a.X + b.X; Y = a.Y + b.Y }
    static member (-)(a: Vector, b: Vector) = { X = a.X - b.X; Y = a.Y - b.Y }
    static member (*)(a: Vector, by: float) = { X = a.X * by; Y = a.Y * by }
    static member (*)(by: float, a: Vector) = a * by
    static member (*)(a: Vector, b: Vector) = a.X * b.X + a.Y * b.Y
    static member (/)(a: Vector, by: float) = a * (1.0 / by)
    static member (~-)(a: Vector) = a * -1.0
    static member (%)(a: Vector, by: float) = { X = a.X % by; Y = a.Y % by }
    static member Zero = { X = 0.0; Y = 0.0 }
    static member op_Explicit(a: Vector) : float = a.X

type Mask(bits: int) =
    member _.Bits = bits
    static member (&&&)(a: Mask, b: Mask) = Mask(a.Bits &&& b.Bits)
    static member (|||)(a: Mask, b: Mask) = Mask(a.Bits ||| b.Bits)
    static member (^^^)(a: Mask, b: Mask) = Mask(a.Bits ^^^ b.Bits)
    static member (~~~)(a: Mask) = Mask(~~~a.Bits)
    static member (<<<)(a: Mask, by: int) = Mask(a.Bits <<< by)
    static member (>>>)(a: Mask, by: int) = Mask(a.Bits >>> by)

let (|>>) x f = Option.map f x
let (>>=) x f = Option.bind f x
let (<!>) f x = Option.map f x
let (<*>) f x = match f, x with Some f, Some x -> Some(f x) | _ -> None
let (=>) (name: string) (value: int) = name, value
let (!!) (s: string) = s.Length
let (@@) (a: string) (b: string) = a + "/" + b
let (</>) (a: string) (b: string) = a + b
let ( *** ) a b = a * b * 2
let (.+.) a b = a + b + 1