module OpNames

type Doc =
    { Name: string }
    member x.Get(name: string) = x

let ( +. ) (a: Doc) (b: Doc) = a
let (-.) (a: Doc) (b: Doc) = a
let viaSpaced (a: Doc) (b: Doc) = (( +. ) a b).Get "x"
let viaTight (a: Doc) (b: Doc) = ((+.) a b).Get "x"
let viaOther (a: Doc) (b: Doc) = (( -. ) a b).Get "x"
let local (a: Doc) (b: Doc) =
    let (+.) (x: int) (y: int) = "s"
    (1 +. 2).Length
let param (( +. ): Doc -> Doc -> string) (a: Doc) = (a +. a).Length
let piped (a: Doc) = ((|>) a (fun d -> d.Name)).Length
