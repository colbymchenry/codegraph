module Pre1
open System.Threading

type Node(thread: Thread ref, count: int) =
    member this.Count = count
    member this.ensureEditable(thread1) =
        if !thread1 = !thread then
            this
        else
            Node(thread1, count)
    member this.ensureEditable(thread1, count1: int) =
        if !thread1 = !thread then this else Node(thread1, count1)
    member this.edit(thread1: Thread ref) = this.ensureEditable(thread1).Count + this.ensureEditable(thread1, 2).Count

type Amount(n: int) =
    member _.N = n
    static member (~-) (a: Amount) = Amount(-a.N)
    static member (+) (a: Amount, b: Amount) = Amount(a.N + b.N)
    member _.Show(x: int) = x
    member _.Show(x: string) = x.Length

let apply f x = f x
let negated (a: Amount) (b: Amount) = (-a + b).Show(1) + (- a).Show("a")
let applied (cell: (int -> Amount) ref) = (!cell 1).Show(2)
let minus (a: int) (b: int) = Amount(a - -b).Show(1) + Amount(-a + b).Show("b") + Amount(apply (~-) a).Show(1)
