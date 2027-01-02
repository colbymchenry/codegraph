module Shop.Log

type Level =
    | Low
    | High of int

[<Struct>]
type Point = { X: int; Y: int }

type Log =
    static member Write(n: int) = ignore n
    static member Write(n: int64) = ignore n
    static member Write(s: string) = ignore s
    static member Write(f: float) = ignore f
    static member Write(b: bool) = ignore b
    static member Write(c: char) = ignore c
    static member Write(d: decimal) = ignore d
    static member Write(o: int option) = ignore o
    static member Write(items: int list) = ignore items
    static member Write(items: string[]) = ignore items
    static member Write(items: float seq) = ignore items
    static member Write(level: Level) = ignore level
    static member Write(p: Point) = ignore p
    static member Write(f: unit -> int) = ignore (f ())
    static member Write(f: int -> string) = ignore (f 1)
    static member Write(l: Lazy<int>) = ignore l
    static member Write(r: int ref) = ignore r
    static member Write(pair: int * string) = ignore pair
    static member Write(pair: struct (int * string)) = ignore pair
    static member Write(e: exn) = ignore e
    static member Write(a: int, b: int) = ignore (a + b)
    static member Write(a: string, ?times: int) = ignore (a, times)

type Label =
    static member Of(name: string) = ignore name
    static member Of(name: string option) = ignore name
    static member Of(size: float) = ignore size
    static member Of(size: float option) = ignore size

type Put =
    static member At(line: int, ?name: string) =
        Log.Write line
        Label.Of name
    static member At(line: int, ?size: float) =
        Label.Of size
        match size with
        | Some known -> Label.Of known
        | None -> Log.Write line