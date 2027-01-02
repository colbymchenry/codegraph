module rec Shop.Steps

let start n =
    if n = 0 then { Amount = 0m } else next (n - 1)

let told () = (start 1).Show()
let next n = start (n - 1)
let after () = (next 2).Show()

type Plan(days) =
    member this.Last() = Plan(days - 1).First()
    member this.First() = if days = 0 then start 0 else this.Last()
    member this.Text() = this.First().Show() + this.Last().Show()
