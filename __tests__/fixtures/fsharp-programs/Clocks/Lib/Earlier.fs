module Shop.Earlier

open System
open System.IO
open System.Timers
open Shop.Numbers

let full = Log.Write(System.IO.Path.Combine("a", "b"))
let combined = Log.Write(Path.combine "a" "b")
let next = Log.Write(Random(1).Next())
let down = Log.Write(floor 1.5)
let rounded = Log.Write(truncate 1.5)
let raised () = raise (Shop.TimeoutException "late")

module After =
    open System
    open FSharp.Core.Operators

    let next = Log.Write(Random(1).Next())
    let down: float = floor 1.5
    let again = Log.Write(Path.combine "a" "b")