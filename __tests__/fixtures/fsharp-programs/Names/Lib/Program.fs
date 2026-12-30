module App.Program

open App.Second
open type App.Log

let text = Text.size "a"
let written = Write 1
let global' = global.App.Text.size "a"
let print = printfn "%d" (List.length [ Order.first ])

module List =
    let twice items = items @ items

let doubled = List.twice [ 1 ] |> List.length
let private hidden = 1
let shown = hidden

[<EntryPoint>]
let main args =
    Log.Write args.Length
    for arg in args do Write arg
    0
