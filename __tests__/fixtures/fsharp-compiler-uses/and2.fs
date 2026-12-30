namespace Lib

open Lib.Runtime

[<StructuredFormatDisplay("{Columns}")>]
/// A row.
type Row(parent: File, columns: string[]) =
    member _.Columns = columns
    member _.Parent = parent

and File
    private
    (
        rows: Row list
    ) =
    inherit File<Row>(rows)
    member _.Count = rows.Length
