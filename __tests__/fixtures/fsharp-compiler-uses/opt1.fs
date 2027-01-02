module Opt1
open Microsoft.FSharp.Quotations

type Source = A | B

type Results<'Template>() =
    member _.TryGet(expr: Expr<'Template>, ?source: Source) : 'Template option = None
    member _.TryGet(expr: Expr<'Field -> 'Template>, ?source: Source) : 'Field option = None
    member s.Get(expr: Expr<'Template>, ?defaultValue: 'Template, ?source: Source) : 'Template =
        defaultArg (s.TryGet(expr, ?source = source)) (defaultArg defaultValue Unchecked.defaultof<_>)
    member s.Get2(expr: Expr<'Field -> 'Template>, ?source: Source) : 'Field option =
        s.TryGet(expr, ?source = source)

type Size() =
    member val Width = 0 with get, set
    member _.Grow(by: int) = by
    member _.Grow(by: string) = by.Length

type Maker() =
    member _.One(a: int, ?b: int) = Size()
    member _.Text(a: string, ?b: int) = a
    member _.Text(a: int, ?b: int) = string a
    static member Build(a: int) = Size()
    static member Sum([<System.ParamArray>] xs: int[]) = Size()

let useOne (m: Maker) =
    m.One(1).Grow(1) + m.One(1, 2).Grow("a") + m.One(1, b = 2).Grow(1) + m.One(1, ?b = Some 2).Grow("b")

let useText (m: Maker) = m.Text("a", b = 1) + m.Text(1, ?b = None) + m.Text(a = "c")
let useBuild () = Maker.Build(1, Width = 3).Grow(2) + Maker.Build(a = 1).Grow("x")
let useSum () = Maker.Sum(1, 2, 3).Grow(1) + Maker.Sum([| 1; 2 |]).Grow("a") + Maker.Sum().Grow(1)
let asFunction (m: Maker) = [ 1; 2 ] |> List.map m.One |> List.map (fun size -> size.Grow 1)
