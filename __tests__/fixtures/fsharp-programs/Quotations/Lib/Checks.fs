module Cli.Checks

open FSharp.Quotations
open Cli.Results

type Options =
    | Port of int
    | Folder of string
    | Verbose

type Tick = Tick

let test (quoted: Expr<bool>) = ignore quoted
let raises (quoted: Expr<'T>) (check: exn -> Expr<bool>) = ignore (quoted, check)
let untyped (quoted: Expr) = ignore quoted
let results = Results Map.empty

let parsed () =
    test <@ results.Get(Port, 1) = 1 @>
    test <@ results.Get Verbose = Verbose @>
    test <@ results.Contains Verbose @>
    untyped <@@ results.Get(Port, 2) @@>

let defaulted () =
    let parser (_: string) : string = failwith "not called"
    let length (text: string) : int = text.Length
    let make () : string = failwith "failed"

    raises <@ results.Get(Folder, make, parser, showUsage = false) @> (fun e -> <@ e.Message = "failed" @>)
    raises <@ results.Get(Folder, make) @> (fun e -> <@ e.Message.StartsWith "f" @>)
    raises <@ results.Get(Folder, make, code = Processing) @> (fun e -> <@ e.Message.Length = 1 @>)
    Log.Write(results.Get(Folder, make, length))
    Log.Write(results.Get(Folder, make, parser))
    Log.Write(results.Get(Folder, "a", length))

(* one * two *)
let twice (value: int) = <@ value * 2 @>
let ticks = [ Tick; Tick ]
let spliced = <@ %(twice 2) + 1 @>
(**

What follows * is * run by hand.

*)

// In the application
module App =
    let shown = Log.Write 1

// In the tests
let last =
    [ 1
      2 ]
    |> List.iter Log.Write
