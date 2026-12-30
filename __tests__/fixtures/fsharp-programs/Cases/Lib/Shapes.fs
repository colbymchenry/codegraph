module Draw.Shapes

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type Colour =
    | Red
    | Blue
    | Mixed of Colour * Colour

    member this.Name =
        match this with
        | Red -> "red"
        | Blue -> "blue"
        | Mixed(first, second) -> first.Name + second.Name

    member this.With(other: Colour) = Mixed(this, other)
    static member All = [ Red; Blue ]

[<RequireQualifiedAccess>]
type Size =
    | Small
    | Large

    member this.Points() = if this = Size.Small then 1 else 2

/// A module and a case of one name: before a dot it is the module.
type Kind =
    | Line
    | Dot

    member this.Length = 1

module Line =
    let width = 1

type Stack<'T>(items: 'T list) =
    member _.Items = items
    member _.Push(item: 'T) = Stack<'T>(item :: items)
    static member Empty = Stack<'T>([])
    static member Of(item: 'T) = Stack<'T>([ item ])

type Stack =
    static member Sizes = [ Size.Small; Size.Large ]