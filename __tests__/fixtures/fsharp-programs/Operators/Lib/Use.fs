module Maths.Use

open Maths.Vector

let one = { X = 1.0; Y = 2.0 }
let sums = one + one - one
let scaled = one * 2.0 + 3.0 * one
let dot = Log.Write(one * one)
let negative = -one / 2.0
let rest = one % 1.0
let total = List.sum [ one; one ]
let folded = List.reduce (+) [ one; one ]
let length = float one
let compound = Log.Write((one + one).X)
let ordered = Log.Write(1.0 + one.X * 2.0)

let masks = (Mask 1 &&& Mask 2 ||| ~~~(Mask 3)) ^^^ (Mask 1 <<< 2 >>> 1)
let bits = Log.Write masks.Bits

let chained = Some 1 >>= fun n -> Some(n + 1) |>> string
let mapped = (+) <!> Some 1 <*> Some 2
let named = [ "a" => 1; "b" => 2 + 3 ]
let sized = !!"abc" + 1
let path = "a" @@ "b" @@ "c"
let file = Log.Write("a" </> "b" + "c")
let power = 2 *** 3 + 1
let odd = 1 .+. 2 .+. 3
let applied = (@@) "a" "b"
let partly = (</>) "a"
let taken = List.map ((.+.) 1) [ 2 ]
let piped = 1 |> ( *** ) 2
let sections = [ 1; 2 ] |> List.map ((=>) "a")
let inline add (a: ^T) (b: ^T) : ^T = a + b
let added = add 1 1
let compared = Log.Write(if one = one && one <> one then 1 else 2)
let composed = (string >> (!!)) 12
let backwards = string <| !!"ab"
let both = (1, 2) ||> (.+.)
let turned = (.+.) <|| (1, 2)
