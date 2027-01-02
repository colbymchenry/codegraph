module Cli.Results

open System
open FSharp.Quotations

type ErrorCode =
    | Parsing
    | Processing

type Source =
    | CommandLine
    | File of name: string

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

(** # Values

What was given on the command line * by name *, or a default. *)
type Results(values: Map<string, string>) =
    let nameOf (expr: Expr) = expr.ToString()

    (* 2 * 3 * 4, (* nested *) *)
    member _.Get([<ReflectedDefinition>] expr: Expr<'Option>, ?defaultValue: 'Option, ?source: Source) : 'Option =
        ignore (nameOf expr, source)
        defaultArg defaultValue Unchecked.defaultof<'Option>

    member _.Get([<ReflectedDefinition>] expr: Expr<'Field -> 'Option>, ?defaultValue: 'Field, ?source: Source) : 'Field =
        ignore (nameOf expr, source)
        defaultArg defaultValue Unchecked.defaultof<'Field>

    member _.Get([<ReflectedDefinition>] expr: Expr<'Field -> 'Option>, make: unit -> 'Field, ?code: ErrorCode, ?showUsage: bool) : 'Field =
        ignore (nameOf expr, code, showUsage)
        make ()

    member _.Get([<ReflectedDefinition>] expr: Expr<'Field -> 'Option>, make: unit -> 'Field, parser: 'Field -> 'R, ?code: ErrorCode, ?showUsage: bool) : 'R =
        ignore (nameOf expr, code, showUsage)
        make () |> parser

    member _.Get([<ReflectedDefinition>] expr: Expr<'Field -> 'Option>, defaultValue: 'Field, parser: 'Field -> 'R, ?code: ErrorCode, ?showUsage: bool) : 'R =
        ignore (nameOf expr, code, showUsage)
        defaultValue |> parser

    member _.Contains([<ReflectedDefinition>] expr: Expr<'Field -> 'Option>) = values.ContainsKey(nameOf expr)
    member _.Contains([<ReflectedDefinition>] expr: Expr<'Option>) = values.ContainsKey(nameOf expr)