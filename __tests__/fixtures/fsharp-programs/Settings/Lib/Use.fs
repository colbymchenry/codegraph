module App.Use

open App.Settings

let tries = Log.Write current.Limits.Tries
let longer = Log.Write (current.Limits.Longer 1).Tries
let text = Log.Write(current.Limits.Longer "a")
let name = Log.Write current.User.Name
let deep = Log.Write(current.User.Limits.Longer(1).Tries)
let half = Log.Write current.User.Name.Half
let ends = Log.Write "abc".Ends
let central (names: ResizeArray<string>) =
    Log.Write names.Middle
    Log.Write names.Central
let saved = Log.Write Saved.settings.User.Limits.Tries
let whole = Log.Write App.Settings.Saved.settings.User.Name
let first = Log.Write Saved.all.Head.User.Name
let ofType = Log.Write Settings.Default.User.Name
let wait = current.Limits.Wait.TotalSeconds
let twice = Log.Write(System.String.Twice "a")
let joined = System.String.Join(",", [ "a" ]) |> Log.Write

let change () =
    latest <- { latest with Limits = latest.Limits.Longer 2 }
    latest.User.Nick <- "b"
    Log.Write latest.User.Nick
