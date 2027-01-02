namespace Lib.Runtime

type File<'Row>(rows: 'Row list) =
    member _.Rows = rows
