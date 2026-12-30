module Calc.Parser

open Calc.Ast
open Calc.Reader

let private fail (reader: Reader) message = raise (ParseError(message, reader.Position))

let parse (text: string) : Expr =
    let reader = Reader text
    let mutable current = reader.Read()

    let advance () =
        let was = current
        current <- reader.Read()
        was

    let expect c =
        if advance () <> Sign c then
            fail reader $"wants {c}"

    let rec sum () =
        let mutable left = product ()

        while current = Sign '+' do
            advance () |> ignore
            left <- Binary(left, Add, product ())

        left

    and product () =
        let left = atom ()

        if current = Sign '*' then
            advance () |> ignore
            Binary(left, op = Times, right = product ())
        else
            left

    and atom () =
        match advance () with
        | Num n -> Number n
        | Word name when current = Sign '(' ->
            advance () |> ignore
            let args = [ yield sum ()
                         while current = Sign ',' do
                             advance () |> ignore
                             yield sum () ]
            expect ')'
            Call(name, args)
        | Word name -> Name name
        | Sign '(' ->
            let inner = sum ()
            expect ')'
            inner
        | token -> fail reader (sprintf "%A" token)

    sum ()

let rec evaluate (env: Env) expr =
    let self = evaluate env

    match expr with
    | Number n -> n
    | Name name ->
        match env.TryFind name with
        | Some value -> value
        | None -> raise (ParseError(name, 0))
    | Binary(left, Add, right) -> self left + self right
    | Binary(left = l; op = Times; right = r) -> self l * self r
    | Call("max", [ a; b ]) -> max (self a) (self b)
    | Call _ -> nan
    | Let(name, value, body) -> evaluate (env.Add(name, self value)) body

let run text =
    try
        text |> parse |> evaluate Map.empty |> Ok
    with ParseError(message, at) ->
        Error(message, at)
