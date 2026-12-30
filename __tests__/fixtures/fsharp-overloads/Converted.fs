module Use

open System

type Wrap() =
    static member op_Implicit(_: int) : Wrap = Wrap()
[<Struct>]
type Cell =
    val Value: int
    new(value: int) = { Value = value }
    static member op_Implicit(value: int) : Cell = Cell(value)
type Both() =
    static member op_Implicit(_: Both) : int = 13
    static member op_Implicit(_: Both) : Nullable<int> = Nullable 14

type One() =
    member _.Wide(_: int64) = 17
    member _.Wide(_: Nullable<int>) = 18
    member _.Rest(_: int64) = 19
    member _.Rest([<ParamArray>] rest: Nullable<int>[]) = 20
    member _.Made(_: Wrap) = 21
    member _.Made(_: Nullable<int>) = 22
    member _.Steps(_: Nullable<int64>) = 23
    member _.Steps(_: int64) = 24
    member _.StepsMade(_: Nullable<Cell>) = 25
    member _.StepsMade(_: Wrap) = 26
    member _.StepsRest(_: Nullable<int64>) = 27
    member _.StepsRest([<ParamArray>] rest: int64[]) = 28
    member _.Above(_: Nullable<int64>) = 29
    member _.Above(_: obj) = 30
    member _.Any(_: Nullable<int64>) = 31
    member _.Any(_: 'T) = 32
    member _.Late(_: 'T, _: Nullable<'T>) = 33
    member _.Late(_: int, _: int64) = 34
    member _.Ready(_: int) = 35
    member _.Ready(_: Nullable<int>) = 36
type Older() =
    member _.Take(_: int64) = 38
type Newer() =
    inherit Older()
    member _.Take([<ParamArray>] rest: Nullable<int>[]) = 41
type Three() =
    member _.Take(_: float) = 43
    member _.Take(_: int64) = 44
    member _.Take([<ParamArray>] rest: Nullable<int>[]) = 45

type Several() =
    member _.First(a: int64, b: Nullable<int>) = 48
    member _.First(a: Nullable<int>, b: int64) = 49
    member _.Second(_: int, _: Nullable<int>) = 50
    member _.Second(_: int, _: int64) = 51
    member _.Shared(_: int64, _: Nullable<int>) = 52
    member _.Shared(_: int64, _: int64, [<ParamArray>] rest: int[]) = 53
    member _.Mixed(_: Nullable<int>, _: Nullable<int64>) = 54
    member _.Mixed(_: int64, _: Wrap) = 55
    member _.Fewer(_: Nullable<int>, _: Nullable<int>) = 56
    member _.Fewer(_: int, _: int64) = 57
    member _.None(_: obj, _: int) = 58
    member _.None(_: int64, _: int) = 59
    member _.Plain(_: Nullable<Cell>, _: int64) = 60
    member _.Plain(_: Nullable<Cell>, _: Nullable<int64>) = 61
    member _.PlainRest(_: int64, [<ParamArray>] rest: Nullable<int64>[]) = 62
    member _.PlainRest(_: Nullable<int64>, [<ParamArray>] rest: Nullable<int>[]) = 63
    member _.Tail(_: Nullable<int>, [<ParamArray>] rest: int64[]) = 64
    member _.Tail(_: int64, _: Nullable<int>) = 65

type Warned() =
    member _.Take(_: Nullable<int>, _: int) = 68
    member _.Take(_: int64, _: obj) = 69
    member _.Keep(_: int64, _: int) = 70
    member _.Keep(_: Nullable<int>, _: obj) = 71
    member _.Same(_: int64, _: int) = 72
    member _.Same(_: int64, _: obj) = 73
    member _.Close(_: int64, _: int, _: exn) = 74
    member _.Close(_: int64, _: obj, _: exn) = 75
    member _.Alone(_: int, _: exn) = 76
    member _.Alone(_: obj, _: exn) = 77

let use_wide (o: One) (i: int) = o.Wide(i) // 18
let use_wideNone (o: One) (i: int64) = o.Wide(i) // 17
let use_rest (o: One) (i: int) = o.Rest(i) // 20
let use_restNamed (o: One) (s: string) = o.Rest(s.Length) // 20
let use_made (o: One) (i: int) = o.Made(i) // 22
let use_steps (o: One) (i: int) = o.Steps(i) // 24
let use_stepsOne (o: One) (i: int64) = o.Steps(i) // 24
let use_stepsMade (o: One) (i: int) = o.StepsMade(i) // 26
let use_stepsRest (o: One) (i: int) = o.StepsRest(i) // 28
let use_above (o: One) (i: int) = o.Above(i) // 29
let use_any (o: One) (i: int) = o.Any(i) // 31
let use_late (o: One) (i: int) = o.Late(i, i) // 34
let use_both (o: One) (b: Both) = o.Ready(b) // 35
let use_inherited (n: Newer) (i: int) = n.Take(i) // 41
let use_three (t: Three) (i: int) = t.Take(i) // 45
let use_threeNone (t: Three) (i: int64) = t.Take(i) // 44

let use_first (s: Several) (i: int) = s.First(i, i) // 49
let use_firstNamed (s: Several) (i: int) = s.First(a = i, b = i) // 49
let use_firstNamedBack (s: Several) (i: int) = s.First(b = i, a = i) // 49
let use_second (s: Several) (i: int) = s.Second(i, i) // 50
let use_shared (s: Several) (i: int) = s.Shared(i, i) // 52
let use_mixed (s: Several) (i: int) = s.Mixed(i, i) // 55
let use_fewer (s: Several) (i: int) = s.Fewer(i, i) // 56
let use_none (s: Several) (i: int) = s.None(i, i) // 59
let use_plain (s: Several) (i: int) = s.Plain(i, i) // 60
let use_plainRest (s: Several) (i: int) = s.PlainRest(i, i) // 62
let use_tail (s: Several) (i: int) = s.Tail(i, i) // 64

let use_warned (w: Warned) (i: int) (x: 'a) = w.Take(i, x) // 68
let use_warnedLess (w: Warned) (i: int) (x: 'a) = w.Keep(i, x) // 71
let use_warnedNone (w: Warned) (i: int) (x: 'a) = w.Same(i, x) // 72
let use_warnedClose (w: Warned) (i: int) (e: ArgumentException) (x: 'a) = w.Close(i, x, e) // 74
let use_warnedAlone (w: Warned) (e: ArgumentException) (x: 'a) = w.Alone(x, e) // 77

type OfClass() =
    static member op_Implicit(_: OfClass) : int = 1
[<Struct>]
type OfStruct =
    static member op_Implicit(_: OfStruct) : int = 1
type Held() =
    member _.Take(_: obj) = 120
    member _.Take(_: Nullable<int>) = 121
    member _.Any(_: 'T) = 122
    member _.Any(_: Nullable<int>) = 123

/// A `Nullable` is made of a struct alone.
let use_ofClass (h: Held) = h.Take(OfClass()) // 120
let use_ofStruct (h: Held) = h.Take(OfStruct()) // 121
let use_anyOfClass (h: Held) = h.Any(OfClass()) // 122
let use_anyOfStruct (h: Held) = h.Any(OfStruct()) // 123

type Untold() =
    member _.Text(_: string, _: obj) = 132
    member _.Text(_: string, _: int64) = 133
    member _.List(_: int list, _: obj) = 134
    member _.List(_: int list, _: int64) = 135
    member _.Pair(_: string * string, _: obj) = 136
    member _.Pair(_: string * string, _: int64) = 137

/// A value whose type the call has yet to settle is not one a method takes as it is.
let use_null (u: Untold) (i: int) = u.Text(null, i) // 132
let use_nullTyped (u: Untold) (i: int) = u.Text((null: string), i) // 133
let use_text (u: Untold) (i: int) = u.Text("a", i) // 133
let use_failing (u: Untold) (i: int) = u.Text(failwith "a", i) // 132
let use_empty (u: Untold) (i: int) = u.List([], i) // 134
let use_full (u: Untold) (i: int) = u.List([ i ], i) // 135
let use_pairNull (u: Untold) (i: int) = u.Pair((null, "a"), i) // 136
let use_pairFull (u: Untold) (i: int) = u.Pair(("b", "a"), i) // 137
