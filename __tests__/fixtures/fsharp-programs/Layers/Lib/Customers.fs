namespace Shop.Customers

open Shop.Domain

[<RequireQualifiedAccess>]
module Customer =
    let create name : Customer = { Id = Id 1; Name = name }
    let rename name (customer: Customer) = { customer with Name = name }
    let isNamed (customer: Customer) = customer.Name <> ""

module Defaults =
    let title = "customers"
    let limit = "none"