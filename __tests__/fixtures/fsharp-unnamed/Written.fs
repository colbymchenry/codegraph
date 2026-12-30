module Written
type Things() =
    static member (+) (a: Things, b: obj list) = 1
    static member (+) (a: Things, b: 't list) = "a"
let one (x: 'a) = [x]
let two (x: 'b) (y: 'a) = [x], [y]
let unnamed x = [x]
let mixed x (y: 'a) = [x], [y]
let given () : 'a list * 'b list = [], []
let listed<'b, 'a> (x: 'a) (y: 'b) = [x], [y]
type Held() =
    static member One (x: 'a) = [x]
    member _.Two (x: 'b, y: 'a) = [x], [y]
type Stated =
    abstract Both: x: 'b * y: 'a -> 'a list
    abstract Each: 'b -> 'a -> 'a list
// The type parameters of what lists none are written in the order that its type names them.
let use_a1 (a: Things) x = a + one<string> x // 4 5
let use_a2 (a: Things) x = a + one<obj> x // 3 5
let use_a3 (a: Things) x y = a + fst (two<string, obj> x y) // 4 6
let use_a4 (a: Things) x y = a + snd (two<string, obj> x y) // 3 6
let use_a5 (a: Things) x y = a + snd (two<obj, string> x y) // 4 6
let use_a6 (a: Things) x = a + unnamed<string> x // 4 7
let use_a7 (a: Things) x y = a + fst (mixed<string, obj> x y) // 4 8
let use_a8 (a: Things) x y = a + snd (mixed<string, obj> x y) // 3 8
let use_a9 (a: Things) x y = a + snd (mixed<obj, string> x y) // 4 8
let use_b1 (a: Things) = a + fst (given<string, obj> ()) // 4 9
let use_b2 (a: Things) x y = a + fst (listed<string, obj> x y) // 3 10
let use_b3 (a: Things) x y = a + snd (listed<string, obj> x y) // 4 10
let use_c1 (a: Things) x = a + Held.One<string> x // 4 12
let use_c2 (a: Things) (h: Held) x y = a + fst (h.Two<string, obj> (x, y)) // 4 13
let use_c3 (a: Things) (h: Held) x y = a + snd (h.Two<string, obj> (x, y)) // 3 13
let use_d1 (a: Things) (s: Stated) x y = a + s.Both<string, obj> (x, y) // 3 15
let use_d2 (a: Things) (s: Stated) x y = a + s.Both<obj, string> (x, y) // 4 15
let use_d3 (a: Things) (s: Stated) x y = a + s.Each<obj, string> x y // 4 16
