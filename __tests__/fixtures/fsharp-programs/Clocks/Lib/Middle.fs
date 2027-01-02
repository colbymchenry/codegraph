module Shop.Middle

open System.Timers
open Shop

let started = Log.Write((Timer "a").Start())
let root = Log.Write Path.Root
let caught (error: exn) =
    match error with
    | TimeoutException text -> Log.Write text
    | _ -> ()