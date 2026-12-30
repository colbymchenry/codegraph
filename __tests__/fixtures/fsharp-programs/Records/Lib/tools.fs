namespace Tools

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type Settings = { Name: string; Retries: int; Tags: string list }

module Settings =
    let standard = { Name = "a"; Retries = 1; Tags = [] }
    let named name = { standard with Name = name }
    let tagged tag settings = { settings with Tags = tag :: settings.Tags; Retries = 2 }
    let retries { Retries = n } = n