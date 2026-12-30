module ActivePatternResults

open System.Collections.Generic

type Prop(name: string) =
    member _.Title = name
    member _.Size = name.Length

type Shape =
    | Leaf of Prop
    | Node of Prop list

let (|Titled|) (prop: Prop) = prop.Title, prop

let (|Big|Small|) (prop: Prop) = if prop.Size > 3 then Big prop else Small prop.Title

let (|First|_|) (shape: Shape) =
    match shape with
    | Leaf prop -> Some prop
    | Node(prop :: _) -> Some prop
    | Node [] -> None

let (|Longer|_|) (than: int) (prop: Prop) = if prop.Size > than then Some prop else None

let byKey (props: Map<string, Prop>) =
    props |> Seq.map (fun (KeyValue(key, prop)) -> key, prop.Title) |> List.ofSeq

let inDictionary (props: Dictionary<string, Prop>) =
    [ for KeyValue(_, prop) in props -> prop.Size ]

let titled (prop: Prop) =
    match prop with
    | Titled(title, same) -> title.Length + same.Size

let sized (prop: Prop) =
    match prop with
    | Big whole -> whole.Title
    | Small title -> title.Trim()

let first (shape: Shape) =
    match shape with
    | First prop -> prop.Title
    | _ -> ""

let longer (prop: Prop) =
    match prop with
    | Longer 3 found -> found.Title
    | _ -> ""

let failed (problem: exn) =
    match problem with
    | Failure message -> message.Length
    | _ -> 0
