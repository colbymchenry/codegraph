namespace Marks

open System

type Level =
    | Low = 1
    | High = 2

[<AttributeUsage(AttributeTargets.All, AllowMultiple = true)>]
type NoteAttribute(text: string) =
    inherit Attribute()
    member _.Text = text
    member val Kind = "" with get, set
    member val Level = Level.Low with get, set

type CheckAttribute(name: string, order: int) =
    inherit NoteAttribute(name)
    new(order: int) = CheckAttribute("", order)
    member _.Order = order
    member val Skipped = false with get, set

module Kinds =
    [<Literal>]
    let Reason = "why"

    [<Literal>]
    let Kind = "kind"