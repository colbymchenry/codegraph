module Fx.Or1
type Default2 = class end
type Default1 = class inherit Default2 end
type Joined = { Text: string } with
    static member Join (a: Joined, b: Joined) = { Text = a.Text + b.Text }
type Above() =
    static member Join (a: Above, b: Above) = a
type Below() = inherit Above()
type Plain() = class end
type Wide() =
    static member Join (a: 'x, b: Wide) = b
type Shape = Round | Square
type Pick =
    inherit Default1
    static member inline Of (x: ^a, y: ^b, _m: Default1) = ((^a or ^b): (static member Join: _ * _ -> _) x, y)
    static member        Of (x: 'a, y: 'b, _m: Default2) = x
let pick = Unchecked.defaultof<Pick>
let ofJoined (a: Joined) = Pick.Of (a, a, pick)
let ofAbove (a: Above) = Pick.Of (a, a, pick)
let ofBelow (a: Below) = Pick.Of (a, a, pick)
let ofPlain (a: Plain) = Pick.Of (a, a, pick)
let ofPlainAndWide (a: Plain) (b: Wide) = Pick.Of (a, b, pick)
let ofWideAndPlain (a: Wide) (b: Plain) = Pick.Of (b, a, pick)
let ofTuples (a: int * string) = Pick.Of (a, a, pick)
let ofLists (a: int list) = Pick.Of (a, a, pick)
let ofOptions (a: int option) = Pick.Of (a, a, pick)
let ofInts (a: int) = Pick.Of (a, a, pick)
let ofStrings (a: string) = Pick.Of (a, a, pick)
let ofArrays (a: int[]) = Pick.Of (a, a, pick)
let ofFunctions (a: int -> int) = Pick.Of (a, a, pick)
let ofUnions (a: Shape) = Pick.Of (a, a, pick)
let ofIntAndJoined (a: int) (b: Joined) = Pick.Of (b, b, pick), Pick.Of (a, a, pick)
let inline ofRequired (a: ^t when ^t: (static member Join: ^t * ^t -> ^t)) = Pick.Of (a, a, pick)
let ofDeclared<'t> (a: 't) = Pick.Of (a, a, pick)
