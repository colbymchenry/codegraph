namespace Lib

open System.Runtime.CompilerServices

type Json =
    | Text of string
    | Many of Json[]

    member x.Own() = 1

[<Extension>]
type JsonExtensions =

    [<Extension>]
    static member AsText(x: Json) =
        match x with
        | Text s -> s
        | Many _ -> ""

    [<Extension>]
    static member Inner(x) =
        match x with
        | Text _ -> [||]
        | Many items -> items

    [<Extension>]
    static member inline Item(x, index: int) = JsonExtensions.Inner(x).[index]

    [<Extension>]
    static member Padded(x: Json, width: int, [<System.Runtime.InteropServices.Optional>] ?fill: char) =
        JsonExtensions.AsText(x).PadLeft(width, defaultArg fill ' ')

    [<Extension>]
    static member Shout(s: string) = s.ToUpper()
