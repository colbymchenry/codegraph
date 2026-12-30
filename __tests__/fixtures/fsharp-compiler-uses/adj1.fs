module Adj1

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: int -> string) = 3
    static member Of(x: unit -> string) = 4

let name (x: int) : string = string x
let pair (x: int) (y: int) : string = string (x + y)
let made (x: int) () : string = string x
let later (x: int) : unit -> string = fun () -> string x

let negated (a: int) = Pick.Of(name -a)
let negatedThenMore (a: int) (b: int) = Pick.Of(pair -a b)
let signed (a: int) = Pick.Of(name +a)
let subtracted (a: int) (b: int) = Pick.Of(a - b)
let subtractedTight (a: int) (b: int) = Pick.Of(a-b)
let negatedMember (a: string) = Pick.Of(name -a.Length)
let withUnit (a: int) = Pick.Of(made a ())
let withoutUnit (a: int) = Pick.Of(made a)
let unitAfterOperator (a: int) = Pick.Of("x" + made a ())
let appliedTwice (a: int) = Pick.Of(later a ())
let handedOn (a: int) = Pick.Of(later a)
