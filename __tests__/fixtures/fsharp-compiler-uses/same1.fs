namespace Same

type Doc =
    { Text: string }

    static member Load(text: string) = { Text = text }

[<AutoOpen>]
module DocParsing =
    type Doc with

        static member Parse(text: string) = Doc.Load(text.Trim())

namespace Same.Runtime

open Same

type Doc internal (inner: Same.Doc) =
    member _.Inner = inner

    static member Create(text: string) =
        let inner = text |> Doc.Load
        Doc(inner)

    static member Twice(text: string) = Doc.Create(text + text)

    static member Parsed(text: string) = Doc(Doc.Parse text)
