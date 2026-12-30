// What a name is read through: a type, with the arguments written beside it, or another name of one.
module Through

type O() =
    static member (+) (_: O, _: obj list) = 1
    static member (+) (_: O, _: 'T list) = 1

type H<'h>(v: 'h) =
    static member Un (x: 'b) = [x]
    static member Own (x: 'h) = [x]
    static member Both (x: 'h, y: 'b) = [x], [y]
    static member Prop : 'h list = []
    member _.Items = [v]

type D<'d>(v: 'd) =
    inherit H<'d>(v)
    static member Mine (x: 'd) = [x]

type Pair<'a, 'b> =
    static member First (x: 'a) = [x]
    static member Second (x: 'b) = [x]

type U<'u> =
    | Case of 'u
    member this.Items = match this with Case x -> [x]
    static member Make (x: 'u) = [x]

module Inner =
    type H<'h>() =
        static member Own (x: 'h) = [x]
        static member Prop : 'h list = []
    type Name = H<string>
    module Deep =
        type H<'h>() =
            static member Prop : 'h list = []
        type U<'u> =
            | Case of 'u
            member this.Items = match this with Case x -> [x]

type Box<'t>(v: 't) =
    static member Make (x: 't) = [x]
    member _.Held = [v]

module Box =
    let Make (x: 'a) = [box x]

type A = H<string>
type B<'b> = H<'b>
type C = B<obj>
type Swap<'x, 'y> = Pair<'y, 'x>
type V = U<string>
type W<'w> = U<'w>
type Heir(v: string) =
    inherit A(v)
type Strings = System.Collections.Generic.List<string>

let use_own_told (o: O) x = o + H<string>.Own x // 6 10
let use_own_object (o: O) x = o + H<obj>.Own x // 5 10
let use_own_inferred (o: O) (x: string) = o + H<_>.Own x // 5 10
let use_prop_told (o: O) = o + H<string>.Prop // 6 12
let use_prop_object (o: O) = o + H<obj>.Prop // 5 12
let use_of_member_told (o: O) x = o + H<obj>.Un<string> x // 6 9
let use_of_member_object (o: O) x = o + H<string>.Un<obj> x // 5 9
let use_both_first (o: O) x y = o + fst (H<string>.Both<obj> (x, y)) // 6 11
let use_both_second (o: O) x y = o + snd (H<string>.Both<obj> (x, y)) // 5 11
let use_constructed (o: O) x = o + H<string>(x).Items // 6 13
let use_new (o: O) x = o + (new H<obj>(x)).Items // 5 13
let use_nested (o: O) x = o + Inner.H<string>.Own x // 6 30
let use_nested_prop (o: O) = o + Inner.Deep.H<obj>.Prop // 5 35
let use_case_told (o: O) x = o + (U<string>.Case x).Items // 6 25
let use_case_object (o: O) x = o + (Inner.Deep.U<obj>.Case x).Items // 5 38
let use_make (o: O) x = o + U<string>.Make x // 6 26
let use_inherited (o: O) x = o + D<string>.Own x // 6 10
let use_inherited_object (o: O) = o + D<obj>.Prop // 5 12
let use_beside_module (o: O) (x: string) = o + Box.Make x // 5 45
let use_type_beside_module (o: O) x = o + Box<string>.Make x // 6 41
let use_alias (o: O) x = o + A.Own x // 6 10
let use_alias_prop (o: O) = o + A.Prop // 6 12
let use_alias_generic (o: O) x = o + B<string>.Own x // 6 10
let use_alias_object (o: O) x = o + B<obj>.Own x // 5 10
let use_alias_of_alias (o: O) x = o + C.Own x // 5 10
let use_alias_swapped (o: O) x = o + Swap<obj, string>.First x // 6 20
let use_alias_swapped_object (o: O) x = o + Swap<obj, string>.Second x // 5 21
let use_alias_member (o: O) x = o + C.Un<string> x // 6 9
let use_alias_through_module (o: O) x = o + Inner.Name.Own x // 6 30
let use_alias_case (o: O) x = o + (V.Case x).Items // 6 25
let use_alias_case_object (o: O) x = o + (W<obj>.Case x).Items // 5 25
let use_alias_constructed (o: O) x = o + A(x).Items // 6 13
let use_inherits_alias (o: O) x = o + Heir.Own x // 6 10
let use_inherits_alias_value (o: O) = o + Heir("a").Items // 6 13
let use_library_told (o: O) = o + List<string>.Empty // 6
let use_library_object (o: O) = o + List<obj>.Empty // 5
let use_library_method_told (o: O) = o + (System.Linq.Enumerable.DefaultIfEmpty<string>(Seq.empty) |> List.ofSeq) // 6
let use_library_method_object (o: O) = o + List.ofSeq (System.Linq.Enumerable.DefaultIfEmpty<obj>(Seq.empty)) // 5
let use_library_alias (o: O) = o + (Strings() |> List.ofSeq) // 6
let use_alias_alone x = A.Own x // 10
let use_alias_prop_alone = A.Prop // 12
