namespace Web

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

[<AutoOpen>]
module Defaults =
    let port = 80
    let host = "localhost"
    let read (text: string) = text.Length
    type Settings = { Port: int }

module Codes =
    [<Literal>]
    let Found = 200

    [<Literal>]
    let Missing = 404

    let (|Success|Failure|) code = if code = Found then Success else Failure code

type Method =
    | Get
    | Post
    | Other of string

    static member Parse(text: string) =
        match text with
        | "GET" -> Get
        | "POST" -> Post
        | other -> Other other

    member this.Name =
        match this with
        | Get -> "GET"
        | Post -> "POST"
        | Other name -> name

module Method =
    let all = [ Get; Post ]
    let parse text = Method.Parse text