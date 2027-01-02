module Acme.Within
type V(x: int) =
    member _.X = x
    static member op_Explicit (a: V) : int = a.X
    static member (+) (a: V, b: V) = a
    static member (+) (a: V, b: int) = a
    static member Pick(a: int) = a
    static member Pick(a: string) = a
type Sized() =
    member _.Yield(x: int) = [ x ]
    member _.Yield(x: unit) : int list = []
    member _.Zero() : int list = []
    member _.Delay(f: unit -> int list) = f ()
    [<CustomOperation("size")>] member _.Size(x: int list, n: int) = x
let sized = Sized()
let use_a1 (a: V) = $"{int a}" // 4
let use_a2 (a: V) = $"{a + 1} and {(a + a).X,10} or {int a:N2} %d{V.Pick 1}" // 3 4 5 6 7
let use_a3 (a: V) = $"""{V.Pick "a"} {let z = a + a in z}""" // 5 8
let use_a4 (a: V) = printfn $"{int a}" // 4
let use_b1 (size: int) = sized { size 1 } // 11 13 14
let use_b2 (size: int -> unit) = sized { size 1 } // 11 13 14
let use_b3 (size: int) = sized { size 1; size 2 } // 11 13 14
let use_b5 (size: int) = [ size; size + 1 ] //
let use_b6 (size: int -> int) = async { return size 1 } //
