module Acme.Added
open System.Runtime.CompilerServices
type Eb() =
    member _.Return(x: 'a) : 'a option = Some x
    member _.Delay(f: unit -> 'a option) = f
    member _.Run(f: unit -> 'a option) = f ()
[<AutoOpen>]
module Low =
    type Eb with
        member _.Bind(o: 'a list, f: 'a -> 'b option) = f o.Head
[<AutoOpen>]
module High =
    type Eb with
        member _.Bind(o: 'a option, f: 'a -> 'b option) = Option.bind f o
[<Extension>]
type EbExt =
    [<Extension>] static member Zero(_: Eb) : unit option = Some ()
    [<Extension>] static member Using(_: Eb, d: 'd :> System.IDisposable, f: 'd -> 'b option) = f d
let eb = Eb()
let use_a1 () = eb { let! x = [1] in return x } // 4 5 6 10
let use_a2 () = eb { let! x = Some 1 in return x } // 4 5 6 14
let use_a3 () = eb { printfn "x" } // 5 6 17
let use_a4 (d: System.IO.Stream) = eb { use s = d in return s.Length } // 4 5 6 18
type Microsoft.FSharp.Control.AsyncBuilder with
    member _.Bind(o: 'a option, f: 'a -> Async<'b>) : Async<'b> = f o.Value
let use_a5 () = async { let! x = Some 1 in return x } // 25
let use_a6 () = async { let! x = async { return 1 } in return x } // 
type Gen<'s>() =
    member _.Bind(o: 's -> 'a, f: 'a -> 's -> 'b) : 's -> 'b = let r = o in fun s -> f (r s) s
    member _.Return(x: 'a) : 's -> 'a = let y = x in fun _ -> y
let gen<'s> = Gen<'s>()
let use_a8 (o: int -> int) = gen { let! x = o in return x } // 29 30
let use_a9 (o: int -> int) = Gen<int>() { let! x = o in return x } // 29 30
