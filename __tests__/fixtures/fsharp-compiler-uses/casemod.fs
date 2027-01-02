module CaseBesideModule

type Item = { Name: string; Tags: string list }

type Description =
    | List of Item list
    | Option of Item
    | String of string

let firstName (items: Item list) =
    items
    |> List.tryPick (fun item -> Some item)
    |> Option.map (fun item -> item.Name)

let longest (items: Item list) =
    items |> List.map (fun item -> String.length item.Name) |> List.max

let described (item: Item) = (Option item, List [ item ])

let tags (items: Item list) =
    items |> List.collect (fun item -> item.Tags) |> List.map (fun tag -> tag.Length)
