namespace Shop.Domain

type Id = Id of int

type Customer =
    { Id: Id
      Name: string }

type Product =
    { Id: Id
      Name: string
      Price: float }

type Status =
    | Active
    | Closed of reason: string

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s
    static member Write(c: Customer) = ignore c
    static member Write(p: Product) = ignore p
    static member Write(s: Status) = ignore s

[<AutoOpen>]
module Values =
    let limit = 3
    let title = "types"

module Id =
    let value (Id id) = id
    let next (Id id) = Id(id + 1)