module InheritGeneric

open System

type Row(columns: string[]) =
    member _.Columns = columns

type Table<'Item> private (toColumns: Func<'Item, string[]>, items: seq<'Item>, title) =
    member _.Items = items
    member _.Title: string = title
    member _.ColumnsOf(item: 'Item) = toColumns.Invoke item

    new(make: Func<string[], 'Item>, toColumns, lines: string[], title) =
        Table<'Item>(toColumns, lines |> Seq.map (fun line -> make.Invoke(line.Split ',')), title)

type RowTable(lines: string[]) =
    inherit Table<Row>(Func<_, _>(fun columns -> Row(columns)), Func<_, _>(fun row -> row.Columns), lines, "rows")

    member table.Widths = table.Items |> Seq.map (fun row -> row.Columns.Length)

type RowTable with
    member table.First = table.Items |> Seq.tryHead |> Option.map (fun row -> row.Columns)

let widest (table: RowTable) =
    table.Items |> Seq.map (fun row -> row.Columns.Length) |> Seq.max

type Table<'Item> with
    member table.Longest = table.Items |> Seq.maxBy (fun item -> (table.ColumnsOf item).Length)

let longest (table: RowTable) = table.Longest.Columns
