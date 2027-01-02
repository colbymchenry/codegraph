namespace Lib

type Sheet(names: string[], cells: string[]) =
    member _.IndexOf(name: string) = System.Array.IndexOf(names, name)
    member _.Cells = cells

type Line(parent: Sheet, columns: string[]) =
    member _.Item
        with get index = columns.[index]
    member _.Item
        with get columnName = columns.[parent.IndexOf columnName]
    member _.GetColumn index = columns.[index]
    member _.GetColumn columnName = columns.[parent.IndexOf columnName]

module Use =
    let byName (line: Line) (name: string) = line.[name]
    let byIndex (line: Line) = line.[0]
    let viaMethod (line: Line) (name: string) = line.GetColumn name
    let viaIndex (line: Line) = line.GetColumn 2
