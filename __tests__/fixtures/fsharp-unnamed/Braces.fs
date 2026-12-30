module Acme.Braces
type Maybe() =
    member _.Bind(o: int option, f: int -> int option) = f 1
    member _.Return(x: int) = Some x
    member _.Pick(size: int option) = 1
    member _.Pick(size: string) = 2
let maybe = Maybe()
let (!!) (m: Maybe ref) = m.Value
let make (n: int) = Maybe()
let use_a1 (m: Maybe) = m.Pick(size = maybe { return 1 }) // 4 5
let use_a2 () = 1 + (maybe { return 1 }).Value // 4
let use_a3 (r: Maybe ref) = !!r { return 1 } // 4 8
let use_a4 () = make 1 { return 1 } // 4 9
let use_a5 () = Option.map id <| maybe { let! x = Some 1 in return x } |> Option.isSome // 3 4
let use_a6 () = Some 2 = maybe { return 1 } && true // 4
let use_a7 (m: Maybe) = List.map (fun (x: Maybe) -> x.Pick "a") <| [ for x in [ m ] do yield x ] // 6
let use_a8 (m: Maybe) = Seq.toList <| seq { for x in [ m ] do yield x.Pick "a" } // 6
let use_a9 (m: Maybe) = Maybe() { let! x = maybe { return 1 } in return m.Pick "a" + x } // 3 4 6
