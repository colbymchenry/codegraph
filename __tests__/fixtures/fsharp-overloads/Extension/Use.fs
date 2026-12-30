module App.Use
open System.Runtime.CompilerServices
open Lib
let use_cgo (c: Can) = c.Go(1) // 12
let use_cho (c: Can) = c.Ho(1) // 13
let use_cjo (c: Can) = c.Jo(1) // 14
let use_cko (c: Can) = c.Ko(1) // 8
let use_clo (c: Can) = c.Lo(1) // 16
let use_cgs (c: Can) = c.Go("a") // 5
// The F# declarations stand below the last line of Lib.cs, so that a line names one method.
//
//
//
//
//
//
//
//
//
type Fan() =
    member _.Go(x: obj) = "21"
    member _.Ho(x: int64) = "22"
    member _.Jo(x: 'T) = "23"
    member _.Ko(x: int) = "24"
    member _.Lo(x: System.IComparable) = "25"
[<Extension>]
type FanMore =
    [<Extension>] static member Go(c: Fan, x: int) = "28"
    [<Extension>] static member Ho(c: Fan, x: int) = "29"
    [<Extension>] static member Jo(c: Fan, x: int) = "30"
    [<Extension>] static member Ko(c: Fan, x: int) = "31"
    [<Extension>] static member Lo(c: Fan, x: int) = "32"
type Gan() =
    member _.Go(x: obj) = "34"
    member _.Ho(x: int64) = "35"
    member _.Jo(x: 'T) = "36"
    member _.Ko(x: int) = "37"
    member _.Lo(x: System.IComparable) = "38"
type Gan with
    member _.Go(x: int) = "40"
module GanMore =
    type Gan with
        member _.Ho(x: int) = "43"
        member _.Jo(x: int) = "44"
        member _.Ko(x: int) = "45"
        member _.Lo(x: int) = "46"
open GanMore
let use_fgo (c: Fan) = c.Go(1) // 28
let use_fho (c: Fan) = c.Ho(1) // 29
let use_fjo (c: Fan) = c.Jo(1) // 30
let use_fko (c: Fan) = c.Ko(1) // 24
let use_flo (c: Fan) = c.Lo(1) // 32
let use_fgs (c: Fan) = c.Go("a") // 21
let use_ggo (c: Gan) = c.Go(1) // 40
let use_gho (c: Gan) = c.Ho(1) // 43
let use_gjo (c: Gan) = c.Jo(1) // 44
let use_gko (c: Gan) = c.Ko(1) // 37
let use_glo (c: Gan) = c.Lo(1) // 46

type IBag<'K> =
    abstract Count: int
type Bag<'K>() =
    member b.Find(k) = (ignore (box (k: 'K)); "63")
    member b.use_inside(k: 'K) = b.Find k // 63
    interface IBag<'K> with
        member _.Count = 0
[<Extension>]
type BagMore =
    [<Extension>] static member Find(b: IBag<'k>, k: 'k) = "69"
    [<Extension>] static member Seek(b: IBag<'k>, k: 'k) = "70"
let use_bfind (b: Bag<int>) = b.Find 1 // 63
let use_bseek (b: Bag<int>) = b.Seek 1 // 70
