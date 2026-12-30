module Use

type Log() =
    member _.Write(_: obj) = 4
    member _.Write(_: string, _: string) = 5
type Pairs() =
    member _.Add(_: struct (int * int)) = 7
    member _.Add(_: int * int) = 8
    member _.Add(_: int, _: int) = 9
type OfPair() =
    member _.Put(_: (int * int)) = 11
    member _.Put(_: string) = 12
type Units() =
    member _.Ping() = 14
    member _.Ping(_: obj) = 15
    member _.Ping(_: string, _: int) = 16
type Flags() =
    member _.Set(ready: bool) = 18
    member _.Set(ready: int) = 19
    member _.Set(ready: bool, size: int) = 20
type Grid() =
    member _.Item with get (_: obj) = 22
    member _.Item with get (_: int, _: int) = 23

let use_two (l: Log) = l.Write("a", "b") // 5
let use_twoApart (l: Log) = l.Write ("a", "b") // 5
let use_tuple (l: Log) = l.Write(("a", "b")) // 4
let use_tupleApart (l: Log) = l.Write (("a", "b")) // 4
let use_tupleDeep (l: Log) = l.Write((("a", "b"))) // 4
let use_tupleOfOther (l: Log) = l.Write((1, 2)) // 4
let use_tupleNamed (l: Log) = let pair = "a", "b" in l.Write(pair) // 4
let use_tupleTyped (l: Log) = l.Write(("a", "b") : string * string) // 4
let use_structTuple (l: Log) = l.Write(struct ("a", "b")) // 4
let use_structTupleDeep (p: Pairs) = p.Add((struct (1, 2))) // 7
let use_structTupleApart (p: Pairs) = p.Add (struct (1, 2)) // 7
let use_one (l: Log) = l.Write("a") // 4
let use_oneDeep (l: Log) = l.Write(("a")) // 4
let use_oneBare (l: Log) = l.Write "a" // 4
let use_twoDeepItems (l: Log) = l.Write(("a"), ("b")) // 5
let use_ofPair (p: OfPair) = p.Put((1, 2)) // 11
let use_choice (l: Log) c = l.Write((if c then "a", "b" else "c", "d")) // 4
let use_block (l: Log) = l.Write((let a = "a" in a, "b")) // 4

let use_none (u: Units) = u.Ping() // 14
let use_noneApart (u: Units) = u.Ping () // 14
let use_unit (u: Units) = u.Ping(()) // 15
let use_unitApart (u: Units) = u.Ping (()) // 15
let use_unitNamed (u: Units) = let nothing = () in u.Ping nothing // 15

let use_named (f: Flags) = f.Set(ready = true) // 18
let use_namedInt (f: Flags) = f.Set(ready = 1) // 19
let use_namedTwo (f: Flags) = f.Set(size = 1, ready = true) // 20
let use_compared (f: Flags) (ready: int) = f.Set((ready = 1)) // 18
let use_comparedApart (f: Flags) (ready: int) = f.Set ((ready = 1)) // 18
let use_comparedFirst (f: Flags) (size: int) = f.Set((size = 1), 2) // 20

let use_index (g: Grid) = g.[1, 2] // 23
let use_indexOne (g: Grid) = g.[1] // 22
let use_indexTuple (g: Grid) = g.[(1, 2)] // 22
let use_indexTupleDeep (g: Grid) = g.[((1, 2))] // 22
let use_bracket (g: Grid) = g[1, 2] // 23
let use_bracketTuple (g: Grid) = g[(1, 2)] // 22

type Tree() =
    member _.Leaves = 65
type Leaf() =
    member _.Veins = 67
type Sink() =
    member _.Take(_: Tree) = 69
    member _.Take(_: Leaf) = 70
    member _.Take(_: obj) = 71
    member _.Take(_: Tree, _: Leaf) = 72
    member _.Take(_: Leaf, _: Tree) = 73
let same (x: 'a) = x

let use_new (s: Sink) = s.Take(new Leaf()) // 70
let use_newPair (s: Sink) = s.Take(new Leaf(), new Tree()) // 73
let use_newThenPlain (s: Sink) = s.Take(new Tree(), Leaf()) // 72
let use_newToFunction (s: Sink) = s.Take(same (new Leaf())) // 70
let use_newToCase (s: Sink) = s.Take((Some (new Tree())).Value) // 69
let use_newInTuple (s: Sink) = s.Take(snd (new Tree(), new Leaf())) // 70
let use_lazyToFunction (s: Sink) = s.Take((same (lazy new Leaf())).Value) // 70
