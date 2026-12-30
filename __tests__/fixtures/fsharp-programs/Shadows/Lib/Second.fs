namespace Web

[<AutoOpen>]
module Overrides =
    let port = "8080"
    let read (count: int) = string count
    type Settings = { Port: string; Secure: bool }

type Route(path: string) =
    member _.Path = path
    member _.With(n: int) = Route(path + string n)
    member _.With(text: string) = Route(path + text)
    static member Join(a: Route, b: Route) = Route(a.Path + b.Path)
    member this.Join(other: Route) = Route.Join(this, other)
    member _.Item with get (i: int) = path.[i]
    member _.Item with get (name: string) = path + name