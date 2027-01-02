module App.Use
open Lib
type Fin() =
    member _.Only(a: inref<int>) = "4"
    member _.M1(a: int, b: obj) = "5"
    member _.M1(a: inref<int>, b: inref<int>) = "6"
    member _.M3(a: inref<int>) = "7"
    member _.M3(a: obj) = "8"
    member _.M7(a: inref<int>) = "9"
    member _.M7(a: int) = "10"
let use_m1 (x: Ins) = x.M1(1, 1) // 6
let use_m2 (x: Ins) = x.M2(1, 1) // 8
let use_m3 (x: Ins) = x.M3(1) // 11
let use_m4 (x: Ins) = x.M4(1) // 13
let use_m5 (x: Ins) = x.M5(1) // 15
let use_m6 (x: Ins) = x.M6(1, 1) // 16
let use_m7 (x: Ins) = x.M7(1) // 19
let use_m1v (x: Ins) (v: int) = x.M1(v, v) // 6
let use_m3v (x: Ins) (v: int) = x.M3(v) // 11
let use_m1a (x: Ins) = (let mutable v = 1 in x.M1(&v, &v)) // 7
let use_m7a (x: Ins) = (let mutable v = 1 in x.M7(&v)) // 18
let use_m7m (x: Ins) = (let mutable v = 1 in x.M7(v)) // 19
let use_only (x: Ins) (v: int) = x.Only(&v) // 5
let use_f1v (x: Fin) (v: int) = x.M1(v, v) // 5
let use_f1a (x: Fin) = (let mutable v = 1 in x.M1(&v, &v)) // 6
let use_f3v (x: Fin) (v: int) = x.M3(v) // 8
let use_f7 (x: Fin) = x.M7(1) // 10
let use_f7a (x: Fin) = (let mutable v = 1 in x.M7(&v)) // 9
let use_fonly (x: Fin) (v: int) = x.Only(&v) // 4
