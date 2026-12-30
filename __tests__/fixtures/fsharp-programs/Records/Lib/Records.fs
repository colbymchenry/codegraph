namespace Tools

type Owner = { Settings: Settings; Age: int }

module Owners =
    let one = { Settings = Settings.standard; Age = 3 }
    let renamed = { one with Settings = { Settings.standard with Name = "b" } }
    let full = { Name = "d"; Retries = 1; Tags = [] }
    let anonymous = {| Name = "a"; Size = 1 |}
    let names () =
        let mine = one.Settings
        Log.Write mine.Name
        Log.Write anonymous.Name
        Log.Write anonymous.Size
        mine.Tags |> List.iter Log.Write
    let copied =
        Settings.standard
        |> Settings.tagged "x"
        |> fun settings -> { settings with Name = "e" }
    let mutable count = 0
    let update n =
        count <- n
        Log.Write count