module Calc.Ast

type Expr =
    | Number of float
    | Name of string
    | Binary of left: Expr * op: Op * right: Expr
    | Call of name: string * args: Expr list
    | Let of string * Expr * Expr

and Op =
    | Add
    | Times

    member this.Symbol =
        match this with
        | Add -> "+"
        | Times -> "*"

type Env = Map<string, float>

exception ParseError of message: string * position: int

let rec show expr =
    match expr with
    | Number n -> string n
    | Name name -> name
    | Binary(left, op, right) -> $"({show left} {op.Symbol} {show right})"
    | Call(name, args) ->
        let shown = args |> List.map show |> String.concat ", "
        name + "(" + shown + ")"
    | Let(name, value, body) -> sprintf "let %s = %s in %s" name (show value) (show body)