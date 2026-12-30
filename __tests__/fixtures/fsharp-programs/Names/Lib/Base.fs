namespace App

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

module Text =
    let size (s: string) = s.Length
    let join a b = a + b
    module Inner =
        let size (n: int) = n + 1
        let deep = size 1

[<AutoOpen>]
module Always =
    let always = 1
    type Kept = { Kept: int }
    [<AutoOpen>]
    module Further =
        let further = always + 1

[<RequireQualifiedAccess>]
module Strict =
    let value = "a"
    type Mode =
        | On
        | Off

[<RequireQualifiedAccess>]
type Colour =
    | Red
    | Blue

type Level =
    | Low = 0
    | High = 1

type Weight = Weight of int

module Weight =
    let zero = Weight 0
    let value (Weight w) = w