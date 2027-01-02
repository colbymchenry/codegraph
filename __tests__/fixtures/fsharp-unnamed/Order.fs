module Order
type Things() =
    static member ($) (a: Things, b: obj list) = 1
    static member ($) (a: Things, b: 't list) = "a"
    static member (+) (a: Things, b: obj list) = 1
    static member (+) (a: Things, b: 't list) = "a"
    static member Join (a: Things, b: obj list) = 1
    static member Join (a: Things, b: 't list) = "a"
type Held<'t>(v: 't) =
    static member (!!) (a: Held<obj>) = 1
    static member (!!) (a: Held<'u>) = "a"
type Joins() =
    member _.Return(b: obj list) = 1
    member _.Return(b: 't list) = "a"
type Row = { Name: string }
let one (x: 'a) = [x]
let held (x: 'a) = Held<'a>(x)
let use_a1 (a: Things) (x: string) = a $ one x // 4 16
let use_a2 (a: Things) (x: string list) = a $ List.rev x // 4
let use_a3 (a: Things) (x: string) = let f y = [y] in a $ f x // 4
let use_a4 (a: Things) (x: string) = a $ (if x = "" then one x else []) // 4 16
let use_a5 (a: Things) (x: string) = a $ one { Name = x } // 4 16
let use_a6 (a: Things) (x: string []) = a $ one x.[0] // 4 16
let use_a7 (a: Things) (x: string) = a $ (x |> one) // 4 16
let use_a8 (a: Things) (x: string) = ($) a (one x) // 4 16
let use_a9 (a: Things) (x: string) = (a, a $ one x) // 4 16
let use_b1 (a: Things) = a $ ["a"] // 3
let use_b2 (a: Things) (x: string) = a $ one (match x with y -> y) // 3 16
let use_b3 (a: Things) (x: string []) = a $ one (x[0]) // 3 16
let use_b4 (a: Things) (x: string) = a $ List.map (fun y -> y) (one x) // 3 16
let use_b5 (a: Things) (x: string) = a $ one [x] // 3 16
let use_b6 (a: Things) (x: string) = (($) a) (one x) // 3 16
let use_b7 (a: Things) (x: string) = (fun y -> y) a $ one x // 3 16
let use_c1 (x: string) = !!(held x) // 11 17
let use_c2 (x: string) = !!(held (id x)) // 11 17
let use_c3 (x: string) = !!(held [x]) // 10 17
let use_d1 (a: Things) (x: string) = ((^m or ^x): (static member Join: ^m * ^x -> _) (a, one x)) // 8 16
let use_d2 (a: Things) (x: string) = ((^m or ^x): (static member Join: ^m * ^x -> _) (a, ["a"])) // 8
let use_e1 (b: Joins) (x: string) = b { return one x } // 14 16
let use_f1 (a: Things) (x: string) = a + one x // 5 16
let use_f2 (a: Things) (x: string) = a + (x |> one) // 6 16
let use_f3 (a: Things) (x: string) = a + (x :: []) // 5
let use_f4 (a: Things) (x: string) = a + ([x] @ []) // 5
let use_f5 (a: Things) (x: string) = a $ (x :: [x]) // 3
let use_f6 (a: Things) (x: string) = a $ (x :: []) // 4
type Finish() =
    static member (%.) (a: 'a, b: Finish) = 1
type Begin() =
    static member (/.) (a: Begin, b: 'b) = Finish()
// Of what the operator takes nothing is told before an operand after it, or a use of the function around it, is read.
let use_g1 (b: Begin) x y = y %. (match x with z -> b /. z) // 47 49
let use_g2 (b: Begin) x y = y %. (y %. (match x with z -> b /. z) |> fun _ -> b /. y) // 47 49
let use_g3 (b: Begin) x y = (let g z = y %. z in g (b /. x)) // 47 49
let use_g4 (b: Begin) x y = (fun z -> y %. z) (b /. x) // 47 49
let use_g5 (b: Begin) x y = [ y %. (if x = 1 then (let z = x in b /. z) else b /. x) ] // 47 49
let use_g6 (b: Begin) = (let add x y = x + y in add 1 2 %. (match 1 with z -> b /. z)) // 47 49
