module OpUse

type Doc =
    { Name: string }
    member x.Get(name: string) = x

let (+.) (a: Doc) (b: Doc) = a
let joined (a: Doc) (b: Doc) = (a +. b).Get "x"
let asValue (a: Doc) (b: Doc) = ((+.) a b).Get "x"
let sum (a: int) (b: int) = (a + b).ToString()
