module Draw.Shape

exception TooBig of size: int * name: string

[<Struct>]
type Size = { Width: float; Height: float }

type Shape =
    | Empty
    | Circle of radius: float
    | Box of width: float * height: float
    | Label of text: string * at: Size
    | Group of Shape list

module Colours =
    type Colour =
        | Red
        | Named of string * int

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s
    static member Write(f: float) = ignore f
    static member Write(s: Shape) = ignore s
    static member Write(s: Size) = ignore s
    static member Write(items: Shape list) = ignore items

let (|Even|Odd|) n = if n % 2 = 0 then Even else Odd
let (|Positive|_|) n = if n > 0 then Some n else None
let (|DividedBy|_|) by n = if n % by = 0 then Some(n / by) else None
let (|Trimmed|) (s: string) = s.Trim()