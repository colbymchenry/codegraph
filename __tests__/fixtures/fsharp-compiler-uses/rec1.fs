module Rec1

type Prop = { Name: string; Size: int }
type Other = { Name: string; Kind: int }

type private Parsed =
    | Short of string
    | Full of property: Prop
    | Renamed of property: Prop * original: string

let make (p: Prop) = p

let private run (parsed: Parsed) (schema: Prop option[]) =
    match parsed with
    | Short _ -> ()
    | Full prop ->
        let name = if prop.Name = "" then "x" else prop.Name
        schema.[0] <- Some { prop with Name = name }
    | Renamed(prop, _) ->
        let prop =
            { prop with
                Name = prop.Name + "!" }
        schema.[1] <- Some prop

let direct (prop: Prop) = { prop with Name = "a" }
let viaCall () = { make { Name = ""; Size = 1 } with Name = "b" }

type Twin = { Name: string; Size: int }

let annotated: Prop = { Name = "a"; Size = 1 }
let unannotated = { Name = "a"; Size = 1 }
let passed = make { Name = "a"; Size = 1 }
let listed: Prop list = [ { Name = "a"; Size = 1 }; { Name = "b"; Size = 2 } ]
let returned () : Prop = { Name = "a"; Size = 1 }
let copied (items: Prop list) = items |> List.map (fun item -> { item with Name = "c" })
