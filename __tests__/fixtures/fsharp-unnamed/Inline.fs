module Acme.Inline
type A = { V: int }
type Money(x: int) =
    member _.X = x
    static member (+) (a: Money, b: int) = a
    static member (+) (a: Money, b: string) = a
    static member Zero = Money 0
type Solo(x: int) =
    member _.X = x
    static member (+) (a: Solo, b: Solo) = a
    static member op_Explicit (a: Solo) : int = a.X
    static member Join(a: Solo, b: int) = a
    static member Join(a: Solo, b: string) = a
    static member Only(a: Solo, b: int) = a
type Two(x: int) =
    static member op_Explicit (a: Two) : int = 1
    static member op_Explicit (a: Two) : string = ""
type Over = Over with
    static member ($) (a: A, _: Over) = 1
    static member ($) (a: int, _: Over) = ""
type One = One with
    static member ($) (a: 'T, _: One) = 1
type C() =
    static member ($) (a: C, _: Over) = 1
    static member ($) (a: C, _: One) = 1
type Mapped = Mapped with
    static member Map(x: 'a list, f: 'a -> 'b, _: Mapped) = List.map f x
    static member Map(x: 'a option, f: 'a -> 'b, _: Mapped) = Option.map f x
let inline open_a1 x = x $ Over // 19 20
let inline open_a2 (m: Money) x = m + x // 5 6
let inline open_a3 (m: Money) x : Money = m + x // 5 6
let inline open_a4 (m: Money) x = List.fold (+) m x // 5 6
let inline open_a5 (m: Money) x = -(m + x) // 5 6
let inline open_b1 (m: Solo) (x: ^b) = ((^a or ^b): (static member Join: ^a * ^b -> Solo) (m, x)) // 12 13
let inline open_b2 (x: Two) : ^r = ((^s or ^r): (static member op_Explicit: ^s -> ^r) x) // 16 17
let inline open_b3 (f: ^a -> ^b) (x: ^x) : ^y = let inline call (m: ^m, x: ^i) = ((^m or ^i): (static member Map: _ * _ * _ -> _) (x, f, m)) in call (Mapped, x) // 27 28
// Its result alone rules out the first (-), which takes any type within Shape: F# waits for the use.
type Shape() = class end
[<Sealed>]
type Closed() = class end
type Kit() =
    static member (-) (a: Kit, b: Shape) = 1
    static member (-) (a: Kit, b: string) = ""
    static member (/) (a: Kit, b: Closed) = 1
    static member (/) (a: Kit, b: string) = ""
    static member ($) (a: Kit, b: 'T) = 1
    static member ($) (a: Kit, b: int) = 1
    static member ($) (a: Kit, b: string) = 1
    static member (%) (a: Kit, b: 'T when 'T :> Shape) = 1
    static member (%) (a: Kit, b: int) = 1
    static member (%) (a: Kit, b: string) = 1
    static member (>>.) (a: Kit, b: 'T list) = 1
    static member (>>.) (a: Kit, b: int) = 1
    static member inline (^^.) (a: Kit, b: 'T) = (^T: (member Length: int) b)
    static member (^^.) (a: Kit, b: int) = 1
    static member (^^.) (a: Kit, b: string) = 1
    static member (.%.) (a: Kit, b: 'T) = if b = b then 1 else 0
    static member (.%.) (a: Kit, b: int) = 1
    static member (.%.) (a: Kit, b: string) = 1
type Part() =
    static member ($) (a: Kit, b: Part) = 1
let inline open_d1 (k: Kit) x : string = k - x // 42 43
let inline open_d2 (k: Kit) x = k % x // 49 50 51
// The first of them takes any value: F# may have chosen it before any use.
let inline open_d3 (k: Kit) x = k $ x // 46 47 48
let inline open_d4 (k: Kit) x = k ^^. x // 54 55 56
let inline open_d5 (k: Kit) x = k .%. x // 57 58 59
let some_d6 (k: Kit) (p: Part) = (let inline of_ x = k $ x in of_ p) // 46 61
let some_d7 (k: Kit) = (let inline of_ x = k .%. x in of_ 1) // 57 58
let use_d1 (k: Kit) = (let inline of_ x = k ^^. x in of_ 1) // 55
let inline open_d8 (k: Kit) x : string = k / x // 44 45
let inline open_d9 (k: Kit) x = k >>. x // 52 53
let inline open_c1 (xs: ^T list) = List.sum xs //
let inline open_c2 (x: ^T) = (^T: (member X: int) x) //
let inline open_c3 x = int x //
let inline open_c4 (x: A) o = x $ o //
let inline use_a1 (m: Solo) x = m + x // 10
let inline use_a2 (m: Solo) x = x + m // 10
let inline use_a3 x = x $ One // 22
let inline open_a6 (x: ^a) = ((x $ Over): string) // 19 20
let inline open_a7 (m: Money) (x: ^a when ^a: struct) = m + x // 5 6
let inline use_a6 (m: Solo) x = m + x + x // 10
let inline use_a7 (m: Solo) = int m // 11
let inline use_a8 (m: Solo) (x: ^b) = ((^a or ^b): (static member Only: ^a * ^b -> Solo) (m, x)) // 14
let use_b1 (a: A) = open_a1 a // 29
let use_b2 (c: C) = open_a1 c + use_a3 c // 29 79
let use_b3 (m: Money) = open_a2 m 3 // 30
let use_c1 (c: C) = (let inline add x = x $ Over in add c) // 24
let use_c2 (c: C) = (let inline add x = x $ Over in add c, add 1) // 20 24
let use_c3 (c: C) = (let add x = x $ Over in add c) // 24
let some_c4 (c: C) = (let inline add x = x $ One in add c) // 22 25
let use_c5 (c: C) = (let inline add x = x $ Over in let inline twice x = add x in twice c) // 24
type Tool() =
    static member (-) (a: Tool, b: _ list) = 1
    static member (-) (a: Tool, b: 'T option) = 1
    static member (/) (a: Tool, b: 'T list) = 1
    static member (/) (a: Tool, b: int) = 1
let inline open_e1 (t: Tool) x = t - x // 94 95
// The uses of open_e2 call the first (/), those of the others the second.
let inline open_e2 (t: Tool) x : ^r = t / x // 96 97
let inline open_e3 (t: Tool) x = t / x // 96 97
let inline open_e4 (t: Tool) (x: ^x) : ^r = t / x // 96 97
type Gear() =
    static member (%) (a: int, _: Gear) = 1
    static member (%) (a: string, _: Gear) = 1
// Only int has both ($) and (%): F# chooses for each with no regard to the other.
let inline open_f1 x = let a = x $ Over in x % Gear() // 19 20 | 104 105
let use_f2 (t: Tool) = (let inline of_ x : ^r = t / x in (of_ [1]: int)) // 96
let use_f3 (t: Tool) = (let inline of_ (x: ^x) : ^x = t / x in of_ 1) // 97
// F# has not read the bodies of the methods below open_g1, and leaves the choice to each use; it has at open_g2.
type Late() =
    static member inline open_g1 x = x + Late() // 113 114
    static member (+) (a: int, _: Late) = 1
    static member (+) (a: 'T list, _: Late) = 1
    static member inline open_g2 x = x + Late() // 113 114
// High's is better than the first of Low, and that one than the second: F# calls one that is better than every other.
type Low() =
    static member (%) (a: Low, b: 'T) = 1
    static member (%) (a: Low, b: Q) = 1
and I = interface end
and Q() = interface I
type High() =
    inherit Low()
    static member (%) (a: High, b: I) = 1
let inline open_h1 x = High() % x // 118 119 124
type Pairs() =
    static member (*) (a: Pairs, b: System.Collections.Generic.Dictionary<'K, 'V>) = 1
    static member (*) (a: Pairs, b: _ ResizeArray) = 1
let inline open_h2 x = Pairs() * x // 127 128
// F# makes a type that the code names another only where nothing else fits.
type Named() =
    static member ($) (a: Named, b: Shape list) = 1
    static member ($) (a: Named, b: 'T list) = 1
let use_i1 (n: Named) = (let inline of_ (x: ^x list) = n $ x in of_ [1]) // 133
let use_i2 (n: Named) = (let of_ (x: 'a list) = n $ x in of_ [1]) // 133
let use_i3 (n: Named) = (let of_ (x: 'a list) = (let y = List.rev x in n $ y) in of_ [1]) // 133
type Left() =
    static member Go(a: Left, b: int) = 1
    static member Go(a: Left, b: string) = 1
type Right() =
    static member Go(a: Right, b: int) = 1
    static member Go(a: Right, b: string) = 1
// Each of the two functions has type variables of its own, though their names are the same.
let use_i4 (l: Left) (r: Right) = (let inline f (m: ^m, x: ^x) = ((^m or ^x): (static member Go: _ * _ -> _) m, x) in let inline g (m: ^m, x: ^x) = ((^m or ^x): (static member Go: _ * _ -> _) m, x) in f (l, 1) + g (r, "")) // 138 142
type Cell<'a> = { mutable Value: 'a }
let celled (x: 'x) = { Value = x }
let valueOf (c: Cell<'x>) = c.Value
let watch (c: Cell<'x>) (f: 'x -> unit) = ()
let mapped (f: 'x -> 'y) (c: Cell<'x>) : Cell<'y> = let made = celled (f (valueOf c)) in watch c (f >> fun x -> ()); made
type Log() =
    member _.Write(x: int) = 1
// A type variable that the head of a declaration names is each use's to choose, whatever the body does not tell.
let use_i5 (c: Cell<string -> Log>) = (let d = c |> mapped (fun make -> make "a") in let l = valueOf d in l.Write 1) // 147 149 151
// The type that a (/.) gives is not told before F# chooses one: a (%.) of that type counts for one more.
type Begin() =
    static member (/.) (x: Begin, y: 'T list) : string = ""
    static member (/.) (x: Begin, y: int) : Next = Next()
    static member (%.) (x: string, y: Begin) = 1
and Next() =
    static member (%.) (x: Next, y: Begin) = 1
let inline open_j1 (b: Begin) x = (b /. x) %. b // 156 157 | 158
let inline open_j2 (b: Begin) x = (let y = b /. x in y %. b) // 156 157 | 158
// An operand that F# reads after the operator, and what a local function is given, tell the types of a requirement made before them.
type Start() =
    static member (/.) (x: Start, y: 'b) : Stop = Stop()
and Stop() =
    static member (%.) (x: 'a, y: Stop) = 1
let inline use_k1 (s: Start) x y = y %. (match x with z -> s /. z) // 165 167
let inline use_k2 (s: Start) x y = (let g z = y %. z in g (s /. x)) // 165 167
