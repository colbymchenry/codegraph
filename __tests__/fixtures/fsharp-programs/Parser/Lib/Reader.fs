module internal Calc.Reader

open System
open Calc.Ast

type Token =
    | Num of float
    | Word of string
    | Sign of char
    | End

type Reader(text: string) =
    let mutable position = 0

    let peek () =
        if position < text.Length then text.[position] else '\000'

    let next () =
        let c = peek ()
        position <- position + 1
        c

    let rec skip () =
        if Char.IsWhiteSpace(peek ()) then
            next () |> ignore
            skip ()

    member _.Position = position

    member _.Read() : Token =
        skip ()

        match peek () with
        | '\000' -> End
        | c when Char.IsDigit c ->
            let start = position

            while Char.IsDigit(peek ()) || peek () = '.' do
                next () |> ignore

            Num(float text.[start .. position - 1])
        | c when Char.IsLetter c ->
            let word = Text.StringBuilder()

            while Char.IsLetter(peek ()) do
                word.Append(next ()) |> ignore

            Word(word.ToString())
        | _ -> Sign(next ())