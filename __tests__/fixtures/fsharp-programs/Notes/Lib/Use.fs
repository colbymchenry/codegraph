module Marks.Use

open Marks
open Marks.Kinds

[<Note("a module value", Kind = Reason)>]
let size = 1

[<Note(Kind, Kind = Kind, Level = Level.High)>]
type Order =
    { [<Note("a field", Level = Level.Low)>]
      Total: int }

    [<Check(order = 2, name = "b", Skipped = true)>]
    member this.Twice([<Note("a parameter", Kind = "p")>] by: int) = this.Total * by

[<Check(1, Kind = Reason); Note "alone">]
let check (order: Order) = order.Twice 2

type Shape =
    | [<Note("a case", Kind = Reason)>] Round
    | Square of side: int

[<AbstractClass; Check(3, Level = Level.High, Kind = Kinds.Reason)>]
type Base() =
    [<Note("abstract", Kind = Reason)>]
    abstract Area: int
