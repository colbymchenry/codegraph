module OpMembers

type Money =
    { Amount: int }
    static member ( + ) (a: Money, b: Money) = { Amount = a.Amount + b.Amount }
    static member (-) (a: Money, b: Money) = { Amount = a.Amount - b.Amount }
    member x.Show() = string x.Amount

type IJoin =
    abstract ( ++ ): string -> string

let total (a: Money) (b: Money) = a + b
let less (a: Money) (b: Money) = a - b
let shown (a: Money) (b: Money) = (a + b).Show()
let localOp (a: Money) =
    let ( +. ) (x: Money) (y: int) = { Amount = x.Amount + y }
    (a +. 1).Show()
let (|Even|Odd|) n = if n % 2 = 0 then Even else Odd
let ( |Positive|_| ) n = if n > 0 then Some n else None
let parity n = match n with Even -> "e" | Odd -> "o"
let positive n = match n with Positive p -> p | _ -> 0
