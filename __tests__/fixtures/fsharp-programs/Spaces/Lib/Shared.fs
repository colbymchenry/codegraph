namespace Company

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type Kind =
    | Small = 1
    | Large = 2

namespace Company.Sales

type Order = { Total: int }

[<AutoOpen>]
module internal Helpers =
    let round n = n / 10 * 10
    let describe (order: Order) = string order.Total

module Orders =
    let empty = { Total = 0 }
    let total order = round order.Total

namespace Company.Sales.Reports

open Company
open Company.Sales

type Report(orders: Order list) =
    member _.Sum = orders |> List.sumBy Orders.total
    member _.Kind = if orders.IsEmpty then Kind.Small else Kind.Large

/// What the reports are made with.
module Reports =
    let make orders = Report orders
    let isLarge (report: Report) = if report.Kind = Kind.Large then "large" else "small"

    // Kept for the old reports.
    let older = 1

(** ## The largest order *)
// The first of several.
module Largest =
    let find orders = orders |> List.maxBy Orders.total