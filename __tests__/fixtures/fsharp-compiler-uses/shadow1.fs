module Shadowed

type Conversions =
    static member AsInteger(text: string) = if text.Length > 0 then Some text.Length else None

type Doc() =
    member _.Size = 1

type Sink =
    static member Take(x: int) = 1
    static member Take(x: string) = 2

let asLength (text: string) = Some text.Length
let prefix = "ab"
let (|Parse|_|) func (value: string) = func value
let (|StartsWith|_|) (start: string) (value: string) = if value.StartsWith start then Some() else None
let ( +. ) (a: Doc) (b: Doc) = a

let classify (value: string) =
    match value with
    | Parse Conversions.AsInteger 0 -> "zero"
    | Parse asLength n -> string n
    | StartsWith prefix -> "prefixed"
    | _ -> "other"

let shadowed (value: string) (prefix: string) (asLength: string -> int option) =
    match value with
    | Parse asLength n -> string n
    | StartsWith prefix -> prefix
    | _ -> "other"

let locally (value: string) (prefix: string) =
    let (|Starts|_|) (start: string) (text: string) = if text.StartsWith start then Some() else None
    match value with
    | Starts prefix -> prefix
    | Parse asLength n -> string n
    | _ -> "other"

let spaced (a: Doc) (b: Doc) = (a +. b).Size

let localOperator () =
    let (+.) (x: int) (y: int) = x + y
    1 +. 2

let parameterOperator (( +. ): int -> int -> int) = 1 +. 2

let overStruct () =
    let struct (s, _) = struct ("a", 1)
    Sink.Take s
