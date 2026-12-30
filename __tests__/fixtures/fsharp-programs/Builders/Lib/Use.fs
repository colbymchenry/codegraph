module Flow.Use

open Flow.Result

let parse (s: string) : Result<int, string> = if s = "" then Error "empty" else Ok s.Length
let find (n: int) : string option = Some(string n)

let simple s =
    result {
        let! n = parse s
        Log.Write n
        return n + 1
    }

let mixed s =
    result {
        let! n = parse s
        let! text = find n
        Log.Write text
        do! Ok()
        return! parse text
    }

let branches s =
    result {
        if s = "a" then
            Log.Write "a"
        for c in [ 1; 2 ] do
            Log.Write c
        match! parse s with
        | 0 -> return 1
        | n ->
            Log.Write n
            return n
    }

let guarded s =
    result {
        try
            use reader = new System.IO.StringReader(s)
            let! n = parse (reader.ReadLine())
            return n
        with e ->
            Log.Write e.Message
            return 0
    }

let built =
    query' {
        field "a"
        field "b"
        limit 3
    }

let size = 1
let items = [
    size
    size + 1
    yield! [ 2; 3 ]
]
let pairs = seq {
    for i in 1 .. 3 do
        yield i, string i
        if i > 1 then yield 0, "a"
}
let later = async {
    let! n = async { return 1 }
    Log.Write n
    return string n
}
let ran = Log.Write(Async.RunSynchronously later)
