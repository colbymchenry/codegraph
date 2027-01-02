module Physics.Units

[<Measure>]
type m

[<Measure>]
type s

[<Measure>]
type speed = m / s

type IShape =
    abstract Area: float

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s
    static member Write(shape: IShape) = ignore shape
    static member Write(items: IShape list) = ignore items
    static member Write(f: float) = ignore f

type Held<[<Measure>] 'u>(value: float<'u>) =
    member _.Value = value
    static member (+)(a: Held<'u>, b: Held<'u>) = Held<'u>(a.Value + b.Value)

type Box<'T>(value: 'T) =
    member _.Value = value
    member _.Map(f: 'T -> 'U) = Box<'U>(f value)
    static member Of(value: 'T) = Box<'T>(value)

type Square(side: float) =
    member _.Side = side
    interface IShape with
        member _.Area = side * side

type Pair<'K, 'V when 'K: comparison and 'V: null> = { Key: 'K; Value: 'V }
type Lines = string list
type Handler<'T> = 'T -> unit
type Change = delegate of int * string -> unit
[<Struct>]
type Id = Id of int
type Callback = { Run: int -> string -> unit; Items: Lines }