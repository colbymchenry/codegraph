namespace Lib

open System.Runtime.CompilerServices

type Doc =
    | Text of string
    | Node of (string * Doc) list
    member x.Get(name: string) =
        match x with
        | Node items -> items |> List.find (fun (key, _) -> key = name) |> snd
        | Text _ -> x

[<Extension>]
type DocExtensions =
    [<Extension>]
    static member AsText(x: Doc) =
        match x with
        | Text text -> text
        | Node _ -> ""

module Dynamic =
    let (?) (doc: Doc) (name: string) = doc.Get name
