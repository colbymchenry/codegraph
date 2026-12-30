module App.Settings

open System

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type Limits =
    { Tries: int
      Wait: TimeSpan }

    member this.Longer(by: int) = { this with Tries = this.Tries + by }
    member this.Longer(by: string) = by + string this.Tries

type User(name: string, limits: Limits) =
    member _.Name = name
    member _.Limits = limits
    member val Nick = name with get, set

type Settings =
    { User: User
      Limits: Limits }

    static member Default =
        let limits = { Tries = 1; Wait = TimeSpan.Zero }
        { User = User("a", limits); Limits = limits }

type System.String with
    static member Twice(text: string) = text + text
    member this.Half = this.Substring(0, this.Length / 2)
    member this.Ends = this.Half + this.Substring this.Half.Length

type System.Collections.Generic.List<'T> with
    member this.Middle = this.Count / 2
    member this.Central = this[this.Middle]

let current = Settings.Default
let mutable latest = current

module Saved =
    let settings = current
    let all = [ settings ]