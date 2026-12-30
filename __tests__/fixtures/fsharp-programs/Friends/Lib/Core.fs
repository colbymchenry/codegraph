namespace Bank

open System.Runtime.CompilerServices

[<assembly: InternalsVisibleTo("App")>]
do ()

type Log =
    static member Write(n: int) = ignore n
    static member internal Write(s: string) = ignore s

module Account =
    let internal secret = "a"
    let private hidden = 1
    let shown = hidden

type internal Vault(size: int) =
    member _.Size = size
    member private _.Key = "k"
    member internal this.Open() = this.Key