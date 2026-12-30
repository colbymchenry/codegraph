module Main

open Shop.Domain
open Shop.Services
open Shop.Services.Uses

let title = "main"
let shown = Log.Write title
let mine = Log.Write limit

type Runner() =
    let title = 5
    let twice n = n * 2
    static member Default = Runner()
    member _.Title = Log.Write title
    member _.Twice = twice title
    member this.Again() = this.Twice

let outer = Log.Write title

module Domain =
    let title = 1

let inner = Log.Write Domain.title
let ``other name`` = Log.Write(service.Name)
let ran = Runner.Default.Again()
