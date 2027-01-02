module Shop.Use

open System
open Shop.Log

let literals () =
    Log.Write 1
    Log.Write 1L
    Log.Write "a"
    Log.Write 1.5
    Log.Write true
    Log.Write 'c'
    Log.Write 1.5m
    Log.Write -1
    Log.Write(1, 2)
    Log.Write((1, "a"))
    Log.Write(struct (1, "a"))
    Log.Write("a", times = 2)
    Log.Write("a", ?times = Some 2)

let collections (words: string[]) =
    Log.Write [ 1; 2 ]
    Log.Write [ for i in 1 .. 3 -> i * 2 ]
    Log.Write [| "a"; "b" |]
    Log.Write words[1..]
    Log.Write words[0]
    Log.Write(words.[0])
    Log.Write(seq { 1.0; 2.0 })
    Log.Write [ if words.Length > 0 then 1 else 2 ]
    Log.Write(1 :: [ 2 ])
    Log.Write([ 1 ] @ [ 2 ])

let shapes (level: Level) (point: Point) =
    Log.Write(Some 1)
    Log.Write Low
    Log.Write(High 3)
    Log.Write level
    Log.Write { X = 1; Y = 2 }
    Log.Write { point with X = 3 }
    Log.Write point.X
    Log.Write(fun () -> 1)
    Log.Write(fun n -> string (n + 1))
    Log.Write(lazy 1)
    Log.Write(ref 1)
    Log.Write(InvalidOperationException "a" :> exn)

let choices (level: Level) (text: string) =
    Log.Write(if text = "" then 1 else 2)
    Log.Write(match level with Low -> "low" | High n -> string n)
    Log.Write(match level with | High n when n > 1 -> n | _ -> 0)
    Log.Write(try int text with _ -> 0)
    Log.Write(try text finally ignore text)
    Log.Write(let n = 1 in float n)
    Log.Write(text.Length)
    Log.Write(text.Substring(1).Length)
    Log.Write(text.Trim() + "a")
    Log.Write(text = "a" || text.Length > 1)
    Log.Write(not (text = "a"))
    Log.Write(text.Length + 1)
    Log.Write(-text.Length)
    Log.Write(text |> String.length)
    Log.Write(text :> obj :?> string)
    Log.Write(text: string)

let given () =
    let mutable count = 0
    count <- count + 1
    Log.Write count
    let name, size = "a", 1.0
    Log.Write name
    Log.Write size
    let twice x = x * 2
    Log.Write(twice 3)
    Log.Write(3 |> twice)
    let greet (who: string) = "hello " + who
    Log.Write(greet "you")
    for i in 1 .. 3 do
        Log.Write i
    for word in [ "a"; "b" ] do
        Log.Write word
    while count < 3 do
        count <- count + 1
        Log.Write(count, count)
    [ 1; 2 ] |> List.iter (fun n -> Log.Write n)
    [ "a" ] |> List.map (fun s -> s.Length) |> List.iter Log.Write

let left () =
    Put.At(1, "a")
    Put.At(1, 2.0)
    Put.At(1, name = "b")
    Put.At(1, size = 1.0)
    Put.At(1, ?name = Some "c")
