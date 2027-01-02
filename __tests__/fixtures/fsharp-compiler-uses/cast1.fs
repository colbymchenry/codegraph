module Fx.Cast1
#nowarn "9"
#nowarn "51"
open Microsoft.FSharp.NativeInterop
type Bytes =
    static member Get (value: int, little: bool) = 1
    static member Get (value: int64, little: bool) = 2
    static member Get (value: float, little: bool) = 3
type Kind =
    static member Of (x: int) = 1
    static member Of (x: obj) = 2
    static member Of (x: float) = 3
    static member Of (x: bool) = 4
let readThroughPointer (value: float32) little = (let mutable held = value in Bytes.Get ((&&held |> NativePtr.toNativeInt |> NativePtr.ofNativeInt |> NativePtr.read : int), little))
let negatedAsObject (a: int) = Kind.Of (-a :> obj)
let negatedAsFloat (a: float) = Kind.Of (-a : float)
let sumAsObject (a: int) = Kind.Of (a + -a :> obj)
let testedAfterSum (a: obj) = Kind.Of (a :? int)
let comparedAfterCast (a: int) (b: obj) = Kind.Of (-a :> obj = b)
let pipedAfterCast (a: int) = Kind.Of (-a :> obj |> string |> int)
