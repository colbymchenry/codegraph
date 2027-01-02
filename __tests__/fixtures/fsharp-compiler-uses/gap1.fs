module Gap1

type Sized() =
    member _.Size = 1
type Bare() = class end
type Measure =
    static member inline Of(x: ^a when ^a: (member Size: int)) = 1
    static member Of(x: obj, ?more: int) = 2
type Opt =
    static member Make(x: int, ?y: int) = x
    static member Make(x: string) = 0
type Kind =
    static member Is(f: int -> int) = 1
    static member Is(f: string -> int) = 2

let sized (v: Sized) = Measure.Of v
let bare (v: Bare) = Measure.Of v
let text (v: string) = Measure.Of v
let list (v: int list) = Measure.Of v
let asValueOfText (xs: string list) = List.map Opt.Make xs
let handed () = Kind.Is Opt.Make
let piped (x: int) = x |> Opt.Make
