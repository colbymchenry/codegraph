namespace Shop

open Microsoft.FSharp.Quotations
open Microsoft.FSharp.Quotations.Patterns

module Quoted =
    let isCall (code: Expr) =
        match code with
        | Call(_, called, _) -> called.IsStatic
        | _ -> false

    let nodes = [ Call 1; Leaf "a"; Node.Call 2 ]

    let size node =
        match node with
        | Node.Call n -> n
        | Leaf text -> text.Length

module Read =
    open Shop

    [<Obsolete(1)>]
    let count node =
        match node with
        | Call n -> n
        | Leaf _ -> 0
