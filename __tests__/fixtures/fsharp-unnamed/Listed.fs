module Listed
type Things() =
    static member ($) (a: Things, b: obj list) = 1
    static member ($) (a: Things, b: 't list) = "a"
    static member ($) (a: Things, b: obj []) = 1
    static member ($) (a: Things, b: 't []) = "a"
let one (x: 'a) = [x]
let untold x = [ let y = x in y ]
// Where no `yield` is written, what each statement gives is an item, unless it gives nothing.
let use_a1 (a: Things) (x: string) = (let xs = [ (let y = x in y) ] in a $ xs) // 4
let use_a2 (a: Things) (x: string) = (let xs = [ let y = x in y ] in a $ xs) // 4
let use_a3 (a: Things) (x: string) = (let xs = [ (ignore x; x) ] in a $ xs) // 4
let use_a4 (a: Things) (x: string) = (let xs = [ if x = "" then x ] in a $ xs) // 4
let use_a5 (a: Things) (x: string) = (let xs = [ match x with "" -> () | y -> y ] in a $ xs) // 4
let use_a6 (a: Things) (x: string) = (let xs = [ try x with _ -> "" ] in a $ xs) // 4
let use_a7 (a: Things) (x: string list) = (let xs = [ for y in x do y ] in a $ xs) // 4
let use_a8 (a: Things) (x: string list) = (let xs = [| for y in x do ignore y; y |] in a $ xs) // 6
let use_a9 (a: Things) (x: string) = (let xs = [ for i in 0 .. 3 do (let y = x in ignore y; y) ] in a $ xs) // 4
let use_b1 (a: Things) (x: string) = (let xs = [ if x = "" then x else failwith "" ] in a $ xs) // 4
let use_b2 (a: Things) = (let xs = untold () in a $ xs) // 3 8
let use_b3 (a: Things) (x: string) = (let xs = [ if x = "" then one x ] in a $ xs) // 4 7
let use_c1 (a: Things) (x: string) = (let xs = [ for i in 0 .. 3 do yield x ] in a $ xs) // 4
let use_c2 (a: Things) (x: string) = (let xs = [ if x = "" then yield x ] in a $ xs) // 4
let use_c3 (a: Things) (x: string) = a $ [ if x = "" then x ] // 3
let run (f: unit -> unit) (x: 'a) = f (); x
let use_d1 (a: Things) (x: string) (ys: obj list) = (let xs = [ run (fun () -> for y in ys do y) x ] in a $ xs) // 4 25
let use_d2 (a: Things) (x: string) (ys: obj list) = (let xs = [ if x = "" then run (fun () -> for y in ys do y) x ] in a $ xs) // 4 25
let use_d3 (a: Things) (x: string) (ys: obj list) = (let xs = [ let f () = (for y in ys do y) in x ] in a $ xs) // 4
let use_d4 (a: Things) (x: string) = (let xs = [ if x = "" then () elif x = "a" then x ] in a $ xs) // 4
let use_d5 (a: Things) x = (let xs = [ if true then x ] in a $ xs) // 3
let use_d6 (a: Things) = (let make x = [ for i in 0 .. 3 do x ] in a $ make ()) // 3
