namespace Web

module Client =
    let host = Log.Write host
    let port = Log.Write port
    let status = Log.Write Codes.Found
    let verb = Method.Get
    let verb2 = Method.Post.Name
    let routed = Route("a").With 2

    let send method' =
        match method' with
        | Method.Get -> Log.Write 1
        | Method.Other(name) when name <> "" -> Log.Write name
        | Post
        | Other _ -> ()
