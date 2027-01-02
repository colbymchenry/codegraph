module Conv1
open System

type Money(amount: decimal) =
    member _.Amount = amount
    static member op_Implicit(m: Money) : decimal = m.Amount

type Sink =
    static member Wide(x: int64) = 1
    static member Wide(x: string) = 2
    static member Maybe(x: Nullable<int>) = 1
    static member Maybe(x: string) = 2
    static member Cash(x: decimal) = 1
    static member Cash(x: string) = 2
    static member Cmp(x: int64) = 1
    static member Cmp(x: IComparable) = 2

let count = 1
let cash = Money 2m

let widened () = Sink.Wide count
let nullable () = Sink.Maybe count
let implicitly () = Sink.Cash cash
let either () = Sink.Cmp count
