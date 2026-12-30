module Branches
type Things() =
    static member ($) (a: Things, b: obj list) = 1
    static member ($) (a: Things, b: 't list) = "a"
type Pair() =
    member _.Left = 1
    member _.Right = 2
type Base() = class end
type First() =
    inherit Base()
    static member (!!) (a: First) = 1
type Second() =
    inherit Base()
    static member (!!) (a: Second) = 1
let one (x: 'a) = [x]
// What the first branch gives tells the type of those after it, and of what takes them all.
let use_a1 (a: Things) (x: string) (ys: string list) = a $ (if x = "" then ys else (match x with y -> one y)) // 4 15
let use_a2 (a: Things) (x: string) (ys: string list) = a $ (match x with "" -> ys | _ -> one x) // 4 15
let use_a3 (a: Things) (x: string) (ys: string list) = a $ (try ys with _ -> one x) // 4 15
let use_a4 (a: Things) (x: string) (ys: string list) = a $ (if x = "" then (try ys finally ()) elif x = "a" then one x else one x) // 4 15
let use_a5 (a: Things) (x: string) (ys: string list) = x |> (function "" -> ys | y -> one y) |> fun z -> a $ z // 4 15
let use_a6 (a: Things) (x: string) = a $ (match x with "" -> one x | _ -> []) // 3 15
let use_b1 (c: bool) = (if c then (fun (p: Pair) -> p.Left) else (fun p -> p.Right)) // 6 7
let use_b2 (c: bool) = (match c with true -> (fun (p: Pair) -> p.Left) | _ -> (fun p -> p.Right)) // 6 7
let use_b3 (c: bool) = (try (fun (p: Pair) -> p.Left) with _ -> (fun p -> p.Right)) // 6 7
let use_c1 (c: bool) (x: First) (y: Second) : Base = if c then x else (ignore !!y; y) // 14
let use_c2 (c: bool) (x: First) (y: Second) : Base = match c with true -> x | _ -> (ignore !!x; y) // 11
