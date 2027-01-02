module Physics.Use

open System
open System.Collections.Generic
open Physics.Units

let length = 3.0<m>
let time = 2.0<s>
let measured () =
    Log.Write(length / length)
    Log.Write(float length)
    Log.Write(length * 1.0</m>)
    let speed: float<speed> = length / time
    let held = Held<m>(length + 1.0<m>)
    Log.Write(float (held + held).Value)
    Log.Write(speed * time / 1.0<m>)

let area (shape: #IShape) = shape.Area
let first<'T when 'T :> IShape> (items: 'T list) = area items.Head
let compare' (a: 'a when 'a: comparison) (b: 'a) = max a b
let empty<'T when 'T: null> : 'T = null
let shapes () =
    let square = Square 2.0
    Log.Write square
    Log.Write(square :> IShape)
    Log.Write [ square :> IShape ]
    Log.Write square.Side
    Log.Write(area square)

let box' = Box.Of 1
let mapped = box'.Map(fun n -> string n).Value
let boxes () =
    Log.Write box'.Value
    Log.Write mapped
    Log.Write(Box<string>("a").Value)
    Log.Write((Box 1).Map(string).Value)

let pair: Pair<int, string> = { Key = 1; Value = "a" }
let lines: Lines = [ "a" ]
let handler: Handler<int> = Log.Write
let change = Change(fun n text -> Log.Write n; Log.Write text)
let fired = change.Invoke(1, "a")
let table = Dictionary<string, Box<int>>()
let found () =
    match table.TryGetValue "a" with
    | true, box -> Log.Write box.Value
    | _ -> ()
    table["a"].Value |> Log.Write
let taken (Id n) = Log.Write n
let callback = { Run = (fun n s -> Log.Write n; Log.Write s); Items = lines }
let called = callback.Run 1 "a"
let nested (items: (int * string) list) (more: int[]) (maybe: string option) (rows: int[,]) =
    for (n, text) in items do
        Log.Write n
        Log.Write text
    Log.Write more.[0]
    Log.Write rows.[0, 1]
    maybe |> Option.iter (fun text -> Log.Write text)
let swap (a: byref<int>) = a <- a + 1
let swapped () =
    let mutable n = 1
    swap &n
    Log.Write n
let typeName = typeof<Square>.Name
