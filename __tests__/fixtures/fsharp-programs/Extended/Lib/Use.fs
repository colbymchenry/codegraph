module Tools.Use

open System
open System.Collections.Generic
open Tools

let moved = Point.origin.Moved 1
let placed = Point.Of(1, 2) |> Point.move 3
let far = placed.Far()
let further = placed.Far 5
let words = "a b".Words
let short = Log.Write("abc".Shorten 2)
let twice = Log.Write(String.Twice "a")
let items = List<int>()
let added = items.AddTwice 1
let second = Log.Write(List.second [ 1; 2 ])
let first = Log.Write(List.head [ 1; 2 ])
let zero = Log.Write(Option.orZero None)

module Other =
    open Lengths
    let byText = Log.Write("abc".Shorten "ab")
    let byNumber = Log.Write("abc".Shorten 1)
