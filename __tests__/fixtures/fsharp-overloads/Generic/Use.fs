module App.Use
open Lib
let use_pu () = Der<string>().Put(1) // 6
let use_pu1 () = Der<string>().Put("a") // 7
let use_q1 () = Q().Q1("a") // 9
let use_q1b () = Q().Q1("a", true) // 9
let use_q2 () = Q().Q2("a") // 10
let use_q3 () = Q().Q3("a") // 11
let use_w () = Pt().W(1) // 15 14
let use_w1 () = Pt().W("a") // 14
let use_i () = Log().Info("a") // 17
let use_i1 () = Log().Info("a", 1) // 17
let use_i2 () = Log().Info("a", System.Nullable 1) // 17
let use_ad () = Log().Add(1, "a") // 19
let use_eq () = Log().Eq(Log()) // 22
let use_eq1 () = Log().Eq("a") // 21
let use_rc () = Log().Rec("a") // 24
let use_rc1 () = Log().Rec(Rec(1)) // 23
