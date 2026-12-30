module Acme.Endless
// Nothing tells the type of `result 2` in `use_a1`, so the compiler refuses it. What `$` it is given to
// calls can be the member that requires `$` of another type nothing tells, and so on.
type Num(n: int) =
    static member (+) (a: Num, b: Num) = a
type Stop = Stop
type Turn = Turn
type Last = Last
type Ap = Ap with
    static member Return (_: 'a list, _: Ap) = fun (x: 'a) -> [ x ]
    static member Return (_: 'a option, _: Ap) = fun (x: 'a) -> Some x
    static member Apply (f: ('a -> 'b) list, x: 'a list, _: 'b list, _: Ap) : 'b list = List.map2 (fun f x -> f x) f x
    static member Apply (f: ('a -> 'b) option, x: 'a option, _: 'b option, _: Ap) : 'b option = Option.map2 (fun f x -> f x) f x
    static member Join (x: 'a list list, _: 'a list, _: Ap) : 'a list = List.concat x
    static member Join (x: 'a option option, _: 'a option, _: Ap) : 'a option = Option.flatten x
let inline result (x: 'a) : ^r = let inline call (m: ^m, r: ^r) = ((^m or ^r): (static member Return: _ * _ -> _) r, m) in call (Ap, Unchecked.defaultof< ^r>) x
let inline apply (f: ^f) (x: ^x) : ^r = let inline call (m: ^m, f: ^f, x: ^x, r: ^r) = ((^m or ^f or ^x or ^r): (static member Apply: _ * _ * _ * _ -> _) f, x, r, m) in call (Ap, f, x, Unchecked.defaultof< ^r>)
let inline join (x: ^x) : ^r = let inline call (m: ^m, x: ^x, r: ^r) = ((^m or ^x or ^r): (static member Join: _ * _ * _ -> _) x, r, m) in call (Ap, x, Unchecked.defaultof< ^r>)
type Go = Go with
    static member inline ($) (Go, si) = fun sfi x -> (Go $ x) (apply sfi si)
    static member ($) (Go, Stop) = id
let inline begun a b = (Go $ b) a
let inline start x = (begun << result) x
type Go with static member inline ($) (Go, Last) = fun xii -> join xii
type Go with static member inline ($) (Go, Turn) = fun fii x -> (Go $ x) (join fii)
let use_a1: int list = start (+) (result 2) [1; 2] Stop
