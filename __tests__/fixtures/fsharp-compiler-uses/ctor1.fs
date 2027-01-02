module CtorParams

open System
open System.Collections.Generic

type Leaf(name: string) =
    member _.Name = name
    member _.Size = name.Length

type Tree internal (root, leaves, index) =

    member _.Root = root

    static member Create(names: string list) =
        let root = Leaf "root"
        let leaves = names |> List.map Leaf
        let index = leaves |> List.map (fun leaf -> leaf.Name, leaf) |> Map.ofList
        Tree(root, leaves, index)

    member _.Find(name: string) = index |> Map.find name

    member _.First = leaves |> List.head

    member _.RootSize = root.Size

type Reader(tree: Tree) =
    let cache = Dictionary<string, Leaf>()
    let first = tree.First

    member _.Cached(name: string) = cache.[name].Size

    member _.FirstName = first.Name

    member _.Found(name: string) = tree.Find(name).Size

    member _.RootName = tree.Root.Name

type Mapper(convert: Func<Leaf, string>, pick: Leaf -> int) =
    member _.Convert(leaf: Leaf) = convert.Invoke leaf
    member _.Pick(leaf: Leaf) = pick leaf

let mapper = Mapper((fun leaf -> leaf.Name), (fun leaf -> leaf.Size))

type Pair(left: Leaf, right: Leaf) =
    new(only: Leaf) = Pair(only, only)
    new(name: string) = Pair(Leaf name)
    member _.Left = left
    member _.Right = right

let pairSizes = Pair(Leaf "a").Left.Size + Pair("b").Right.Size
