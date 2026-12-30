namespace Trees

open System.Runtime.CompilerServices

type Tree =
    | Leaf of string
    | Branch of string * Tree list

module Tree =
    let name tree =
        match tree with
        | Leaf name -> name
        | Branch(name, _) -> name

    let children tree =
        match tree with
        | Leaf _ -> []
        | Branch(_, children) -> children

    let rec private below recurse (predicate: Tree -> bool) tree =
        seq {
            for child in children tree do
                if predicate child then
                    yield child

                if recurse then
                    yield! below recurse predicate child
        }

    let descendants recurse predicate tree = below recurse predicate tree

    let inline descendantsNamed recurse names tree =
        let wanted = Set.ofSeq names
        tree |> descendants recurse (name >> wanted.Contains)

[<Extension>]
type TreeExtensions =
    [<Extension>]
    static member Name(tree: Tree) = Tree.name tree

    [<Extension>]
    static member Descendants(tree: Tree, predicate, recurse) = Tree.descendants recurse predicate tree

    [<Extension>]
    static member Descendants(tree: Tree, predicate) = Tree.descendants true predicate tree

    [<Extension>]
    static member Descendants(tree: Tree) = Tree.descendants true (fun _ -> true) tree

    [<Extension>]
    static member Descendants(tree: Tree, names: seq<string>, recurse) = Tree.descendantsNamed recurse names tree

    [<Extension>]
    static member Descendants(tree: Tree, names: seq<string>) = Tree.descendantsNamed true names tree

    [<Extension>]
    static member Descendants(tree: Tree, name: string, recurse) = Tree.descendantsNamed recurse [ name ] tree

    [<Extension>]
    static member Descendants(tree: Tree, name: string) = Tree.descendantsNamed true [ name ] tree

module TreeUse =
    let headings (tree: Tree) =
        match tree.Descendants("thead", false) |> Seq.toList with
        | [ head ] ->
            match head.Descendants("tr", false) |> Seq.toList with
            | [] -> [ head.Name() ]
            | rows -> rows |> List.map (fun row -> row.Name())
        | _ -> []

    let caption (tree: Tree) =
        match List.ofSeq <| tree.Descendants("caption", false) with
        | [] -> ""
        | first :: _ -> first.Name()

    let all (tree: Tree) = tree.Descendants() |> Seq.map (fun t -> t.Name()) |> Seq.toList
    let named (tree: Tree) = tree.Descendants [ "a"; "b" ] |> Seq.map (fun t -> t.Name()) |> Seq.toList
    let chosen (tree: Tree) = tree.Descendants(fun t -> t.Name() = "x") |> Seq.map (fun t -> t.Name()) |> Seq.toList
