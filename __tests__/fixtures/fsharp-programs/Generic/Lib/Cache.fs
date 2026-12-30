module Store.Cache

open System.Collections.Generic

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type Event(name: string) =
    member _.Name = name
    static member Plain() = Event "plain"

type Event<'T>(name: string, value: 'T) =
    inherit Event(name)
    member _.Value = value
    static member Make(value: 'T) = Event<'T>("typed", value)

type Cache<'K, 'V when 'K: equality>() =
    static let shared = Cache<'K, 'V>()
    let items = Dictionary<'K, 'V>()
    static member Default = shared
    member _.Set(key, value) = items.[key] <- value
    member _.Get(key: 'K) : 'V = items.[key]
    member this.GetOrAdd(key: 'K, make: 'K -> 'V) =
        if not (items.ContainsKey key) then this.Set(key, make key)
        this.Get key

[<AbstractClass>]
type Handler<'In, 'Out>() =
    abstract Handle: 'In -> 'Out
    member this.Then(next: Handler<'Out, 'Next>) =
        { new Handler<'In, 'Next>() with
            member _.Handle input = input |> this.Handle |> next.Handle }

type Length() =
    inherit Handler<string, int>()
    override _.Handle text = text.Length

type Show<'T>() =
    inherit Handler<'T, string>()
    override _.Handle value = sprintf "%A" value

let inline tryParse< ^T when ^T: (static member Parse: string -> ^T)> (text: string) : ^T option =
    try Some((^T: (static member Parse: string -> ^T) text)) with _ -> None

let create<'T> (make: unit -> 'T) = make ()
let sized (items: 'T list when 'T: comparison) = items |> List.max