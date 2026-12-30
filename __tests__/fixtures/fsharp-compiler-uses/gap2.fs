module Gap2

type Arity =
    static member Two(a: int) = "one"
    static member Two(a: int, b: int) = "two"
type Pair =
    static member Sum(a: int, b: int) = a + b
type Text =
    static member Of(x: int) = "int"
    static member Of(x: obj) = "obj"
    static member Of(x: string, ?pad: int) = x
type Box(v: int) =
    member _.Add(x: int) = v + x
    member _.Add(x: string) = v + x.Length
type Take =
    static member It(f: int -> string) = 1
    static member It(f: int * int -> string) = 2
    static member It(f: obj -> string) = 3

let bound = Arity.Two
let boundPair = Pair.Sum
let mapped (xs: int list) = xs |> List.map Arity.Two
let mappedPairs (xs: (int * int) list) = xs |> List.map Arity.Two
let mappedBefore (xs: (int * int) list) = List.map Pair.Sum xs
let unknownText = Text.Of
let textOfInts (xs: int list) = xs |> List.map Text.Of
let textOfStrings (xs: string list) = xs |> List.map Text.Of
let onValueOfText (b: Box) = [ "a" ] |> List.map b.Add
let taken () = Take.It Arity.Two
let composed = Arity.Two >> Text.Of
let applied = Text.Of 1
let stored : string -> string = Text.Of
