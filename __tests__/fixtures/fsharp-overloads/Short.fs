module Use

open System.Linq

type Leaf() =
    member _.Up(_: int) = 6
    member _.Up(_: string) = 7
    member _.Up(_: Leaf) = 8
type Tree() =
    member _.Up(_: int) = 10
    member _.Up(_: string) = 11
    member _.Leaf = Leaf()
    member _.Leaves = [| Leaf() |]
    member _.Grow() = Leaf()
    member _.Of<'a>() = Leaf()
type Sink() =
    member _.Take(_: Tree -> Leaf, _: int) = 17
    member _.Take(_: string, _: int) = 18
    member _.Take(_: Leaf, _: int) = 19

let use_method (xs: Tree list) = xs |> List.map _.Up(1) // 10
let use_afterProperty (xs: Tree list) = xs |> List.map _.Leaf.Up("a") // 7
let use_afterCall (xs: Tree list) = xs |> List.map _.Grow().Up(2) // 6
let use_afterIndex (xs: Tree list) = xs |> List.map _.Leaves[0].Up("a") // 7
let use_afterDotIndex (xs: Tree list) = xs |> List.map _.Leaves.[0].Up(1) // 6
let use_afterTypeArgument (xs: Tree list) = xs |> List.map _.Of<int>().Up(1) // 6
let use_inParentheses (xs: Tree list) = xs |> List.map (_.Up("a")) // 11
let use_beforePipe (xs: Tree list) = xs |> List.map _.Grow() |> List.map _.Up("a") |> List.sum // 7
let use_written () : Tree -> int = _.Up(1) // 10
let use_delegate (xs: Tree list) = xs.Select(_.Leaf).Select(_.Up("a")).Sum() // 7
let use_nested (xs: Tree list list) = xs |> List.map (List.map _.Up(1)) // 10
let use_argument (xs: Leaf list) (t: Tree) = xs |> List.map _.Up(t.Leaf) // 8
let use_wildcard (xs: Tree list) = xs |> List.map (fun x -> match x with _ -> x.Up(1)) // 10
let use_given (s: Sink) = s.Take(_.Leaf, 1) // 17
let use_givenCall (s: Sink) = s.Take(_.Grow(), 1) // 17
