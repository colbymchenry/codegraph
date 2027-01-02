module App.Order

open App
open App.Text

let first = size "a"

open App.Text.Inner

let second = size 1

module Shadow =
    let value = 1
    let value2 = value
    let size = value + 1
    let own = size

    module Nested =
        let up = value
        let value = "a"
        let mine = Log.Write value

let third = size 2
let later = Shadow.value + Shadow.Nested.up

let size = 5
let fourth = size

let shadowed (size: string) = Log.Write size
let local () =
    let first = "b"
    Log.Write first
    let first = 2
    Log.Write first

type T = { Size: int }
type U = { Size: string; Other: int }
let u = { Size = "a"; Other = 1 }
let t: T = { Size = 1 }
let sizes = Log.Write u.Size, Log.Write t.Size

let rec even n = if n = 0 then true else odd (n - 1)
and odd n = if n = 0 then false else even (n - 1)

type Tree =
    | Leaf
    | Node of Branch
and Branch = { Left: Tree; Right: Tree }

module rec Loop =
    let start () = finish ()
    let finish () = 1
    type A = { B: B option }
    type B = { A: A }

module Short = App.Text.Inner
let short = Short.size 1
type Text2 = System.Text.StringBuilder
let builder: Text2 = null