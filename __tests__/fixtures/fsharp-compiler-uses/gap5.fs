module Gap5

open System
open System.Collections.Generic

[<Measure>] type m
[<Measure>] type s

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: bool) = 3
    static member Of(x: float) = 4
    static member Of(x: int list) = 6
    static member Of(x: int[]) = 7
    static member Of(x: char) = 8
    static member Of(x: (int * string)) = 9
    static member Of(x: int option) = 10
    static member Of(x: decimal) = 11
    static member Of(x: obj) = 12

type Many =
    static member Sum([<ParamArray>] xs: int[]) = Array.sum xs
    static member Sum(x: string) = x.Length
    static member Sum(x: int, y: string) = x + y.Length

type Maybe() =
    member _.Bind(x: int option, f: int -> string option) = Option.bind f x
    member _.Bind(x: string option, f: string -> string option) = Option.bind f x
    member _.Return(x: string) = Some x
    member _.Return(x: int) = Some (string x)
    member _.ReturnFrom(x: string option) = x
    member _.Zero() : string option = None

let maybe = Maybe()

let measured (d: float<m>) (t: float<s>) = Pick.Of(d / t * t)
let unmeasured (d: float<m>) = Pick.Of(float d)
let anonymous () = Pick.Of({| Name = "a"; Size = 1 |}.Size)
let anonymousName () = Pick.Of({| Name = "a"; Size = 1 |}.Name)
let interpolated (n: int) = Pick.Of($"n = {n}")
let sliced (xs: int[]) = Pick.Of(xs.[1..2])
let slicedList (xs: int list) = Pick.Of(xs[1..])
let slicedText (t: string) = Pick.Of(t.[0..1])
let indexedText (t: string) = Pick.Of(t.[0])
let parsed (t: string) =
    match Int32.TryParse t with
    | true, v -> Pick.Of v
    | _ -> Pick.Of false
let looked (d: Dictionary<string, decimal>) =
    let ok, v = d.TryGetValue "k"
    Pick.Of v + Pick.Of ok
let summedNone () = Many.Sum()
let summedOne () = Many.Sum(1)
let summedThree () = Many.Sum(1, 2, 3)
let summedText () = Many.Sum("a")
let summedMixed () = Many.Sum(1, "a")
let summedArray (xs: int[]) = Many.Sum xs
let boundInt (x: int option) = maybe { let! v = x in return string v }
let boundText (x: string option) = maybe { let! v = x in return v }
let returnedInt (x: int option) = maybe { let! v = x in return! Some (string (v + 1)) }
let named () = Pick.Of(nameof Pick)
let defaulted (x: int option) = Pick.Of(defaultArg x 0)
let optioned (x: int) = Pick.Of(Some x)
let tupled (x: int) = Pick.Of((x, "a"))
let folded (xs: int list) = Pick.Of(xs |> List.fold (fun acc x -> acc + float x) 0.0)
let chosen (xs: string list) = Pick.Of(xs |> List.choose (fun x -> if x = "" then None else Some x.Length))
let grouped (xs: string list) = xs |> List.groupBy (fun x -> x.Length) |> List.map (fun (k, v) -> Pick.Of k + Pick.Of(v.Head))
let conditional (b: bool) = Pick.Of(if b then 1.0 else 2.0)
let matched (x: int option) = Pick.Of(match x with Some v -> string v | None -> "")
let tried (t: string) = Pick.Of(try int t with _ -> 0)
let cast (o: obj) = Pick.Of(o :?> string)
let boxed (x: int) = Pick.Of(box x)
let charOf (t: string) = t |> Seq.map (fun c -> Pick.Of c) |> Seq.sum
let decimals () = Pick.Of(1.5m + 2m)
let stringOf (x: int) = Pick.Of(string x + "!")
let sprinted (x: int) = Pick.Of(sprintf "%d" x)
let lengthOf (xs: int list) = Pick.Of(xs.Length > 0)

type Sheet(cells: int[]) =
    member _.GetSlice(from: int option, upTo: int option) = cells.[defaultArg from 0 .. defaultArg upTo 0] |> List.ofArray
    member _.Item with get (i: int) = string cells.[i]
type Shape =
    static member Of(r: {| Width: int; Height: int |}) = 1
    static member Of(r: {| Radius: float |}) = 2
    static member Of(r: obj) = 3

let cut (s: Sheet) = Pick.Of(s.[1..2])
let cell (s: Sheet) = Pick.Of(s.[1])
let grid (m: int[,]) = Pick.Of(m.[0, *])
let gridCell (m: int[,]) = Pick.Of(m.[0, 1])
let withMore () = Pick.Of({| {| Name = "a" |} with Size = 1 |}.Size)
let annotated (r: {| Name: string; Size: int |}) = Pick.Of r.Name
let nested () = Pick.Of({| Inner = {| Size = 1.5 |} |}.Inner.Size)
let boxOf () = Shape.Of {| Width = 1; Height = 2 |}
let circle () = Shape.Of {| Radius = 1.0 |}
let neither () = Shape.Of {| Side = 1 |}
let made () =
    let r = {| Name = "a"; Size = 1 |}
    Pick.Of r.Size + Pick.Of r.Name
let fromList (rs: {| Size: int |} list) = rs |> List.map (fun r -> Pick.Of r.Size)
