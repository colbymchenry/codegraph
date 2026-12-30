namespace Shop

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type Timer(name: string) =
    member _.Start() = 1
    member _.Name = name

type Path =
    static member Combine(a: string, b: string) = a.Length + b.Length
    static member Root = "root"

type Task = { Title: string; Done: bool }

exception TimeoutException of string

type ObsoleteAttribute(kind: int) =
    inherit System.Attribute()
    member _.Kind = kind

type Node =
    | Call of int
    | Leaf of string

module Numbers =
    let floor (x: float) = 0
    let truncate (x: float) = "none"

    type Random(seed: int) =
        member _.Next() = "next"

    module Path =
        let combine (a: string) (b: string) = a + b