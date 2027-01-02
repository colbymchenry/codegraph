namespace Shadow2

module Values =
    let Thing (x: int) = string x

module Interfaces =
    type Thing =
        abstract Size: int

module Classes =
    type Thing(x: int) =
        member _.Size = x

module AfterInterface =
    open Values
    open Interfaces

    let made = Thing 1
    let sized (t: Thing) = t.Size

module AfterClass =
    open Values
    open Classes

    let made = Thing 1
    let size = made.Size
