namespace Company.Sales

module Orders2 =
    let doubled (order: Order) = { Total = order.Total * 2 }
    let text = describe Orders.empty

namespace Company.Stock

open Company
open Company.Sales

module Orders =
    let empty = "no orders"
    let count = 1

module Uses =
    let mine = Log.Write Orders.empty
    let theirs = Log.Write (Company.Sales.Orders.total { Total = 5 })
    let counted = Log.Write Orders.count
    let summed = Log.Write (Reports.Reports.make []).Sum
    let kind = int Kind.Large
    let kindOf kind =
        match kind with
        | Kind.Small -> "small"
        | _ -> "large"
    let again = Log.Write (kindOf Kind.Small)