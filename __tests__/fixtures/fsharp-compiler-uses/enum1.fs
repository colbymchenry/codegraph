module Enumerating

open System.Collections.Generic
open System.Runtime.CompilerServices

type Prop(name: string) =
    member _.Title = name

type Tree =
    | Leaf of Prop
    | Branch of Tree[]

[<Extension>]
type TreeExtensions =
    [<Extension>]
    static member Children(tree: Tree) =
        match tree with
        | Branch children -> children
        | Leaf _ -> [||]

    [<Extension>]
    static member inline GetEnumerator(tree) = TreeExtensions.Children(tree).GetEnumerator()

    [<Extension>]
    static member inline Item(tree, index) = TreeExtensions.Children(tree).[index]

    [<Extension>]
    static member Prop(tree: Tree) =
        match tree with
        | Leaf prop -> Some prop
        | Branch _ -> None

type Shelf(props: Prop list) =
    member _.GetEnumerator() = (props :> seq<Prop>).GetEnumerator()

let children (tree: Tree) =
    [ for child in tree do
          match child.Prop() with
          | Some prop -> yield prop.Title
          | None -> () ]

let second (tree: Tree) = tree.[1].Prop()

let onShelf (shelf: Shelf) =
    [ for prop in shelf -> prop.Title ]

let inDictionary (props: Dictionary<string, Prop>) =
    [ for entry in props -> entry.Value.Title ]

let inList (props: List<Prop>) =
    [ for prop in props -> prop.Title ]

let inMap (props: Map<string, Prop>) =
    [ for entry in props -> entry.Value.Title ]

let inValues (props: Dictionary<string, Prop>) =
    [ for prop in props.Values -> prop.Title ]

let inArray (props: Prop[]) =
    [ for prop in props -> prop.Title ]

let inSet (props: HashSet<Prop>) =
    [ for prop in props -> prop.Title ]
