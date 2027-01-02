module Web.Server

open Web.Codes

let where = Log.Write port
let on = Log.Write host
let counted = Log.Write(read 1)
let settings = { Port = "1"; Secure = true }
let first: Defaults.Settings = { Port = 1 }
let shown = Log.Write first.Port
let shown2 = Log.Write settings.Port

let answer code =
    match code with
    | Found -> Log.Write "found"
    | Missing -> Log.Write "missing"
    | 500
    | 501 -> Log.Write "failed"
    | Unknown -> Log.Write Unknown

let judge code =
    match code with
    | Success -> Log.Write "good"
    | Failure code -> Log.Write code

let route = Route "/"

let build () =
    let long = route.With(1).With("a")
    Log.Write long.Path
    Log.Write(long.Join(route).Path)
    Log.Write(Route.Join(long, route).Path)
    Log.Write(string long.[0])
    Log.Write long.["a"]
    Log.Write(Method.parse("GET").Name)
    Log.Write(Method.Parse("GET").Name)
    Log.Write Method.all.Length

module Early =
    let port = 1
    let used = Log.Write port

let same = Log.Write port

open Early

let changed = Log.Write port

let handler (port: int) =
    let host = port
    Log.Write host
    fun port -> Log.Write(port + "a")

let host = 5
let other = Log.Write host