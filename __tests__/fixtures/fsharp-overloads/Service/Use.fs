module App.Use
open Lib
let use_a () = Svc().A("a") // 26
let use_a1 () = Svc().A("a", 1) // 26
let use_b () = Svc().B("a") // 28
let use_b1 () = Svc().B("a", 1) // 28
let use_c () = Svc().C(1) // 30
let use_d () = Svc().D(Svc().Name) // 32
let use_d1 () = let s = Svc() in s.D(s.Name) // 32
let use_e () = Svc().E(1) // 34
let use_f () = Svc().F("a", "b") // 36
let use_g () = Svc().G(1) // 39
let use_g1 () = let mutable x = 1 in Svc().G(&x) // 38
let use_g2 () = let x = ref 1 in Svc().G(x) // 38
let use_h () = Svc().H("a") |> fst // 40
let use_h1 () = let mutable x = 1 in Svc().H("a", &x) // 40
let use_h2 () = let mutable x = 1 in Svc().H("a", &x, 1) // 41
let use_i () = Svc().I(Cat()) // 42
let use_j () = Svc().J(1) // 44
let use_j1 () = Svc().J("a") // 45
let use_j2 () = let s = Svc() in s.J(s.Maybe) // 44
let use_k1 () = let x = 1 in Svc().K(&x) // 46
let use_l () = Svc().L(fun x -> x) // 48
let use_l1 () = Svc().L(Del(fun x -> x)) // 48
let use_m () = Svc().M(Color.Red) // 50
let use_m1 () = Svc().M(1) // 51
let use_m2 () = Svc2().M(1) // 51
let use_m3 () = Svc2().M(1L) // 80
let use_n () = Svc().N("a", "b") // 53
let use_n1 () = Svc().N("a") // 52
let use_n2 () = Svc().N("a", "b", "c") // 52
let use_n3 () = Svc().N([|"a"|]) // 52
let use_o () = Svc().O(Cat()) // 55
let use_o1 () = Svc().O("a") // 56
let use_p () = Svc().P() // 57
let use_p1 () = Svc().P(b = 2) // 58
let use_p2 () = Svc().P(c = true) // 57
let use_q () = Svc().Q("a") // 59
let use_q1 () = Svc().Q("a", true, 1) // 59
let use_q2 () = Svc().Q("a", true) // 59
let use_s () = Svc().S([|1|]) // 63
let use_t () = Svc().Tt("a") // 66
let use_t1 () = Svc().Tt(1.0m) // 65
let use_u () = Svc().U(fun x -> x + 1) // 67
let use_v () = Svc().V("a") // 70
let use_num () = let s = Svc() in s.M(s.Num) // 51
let use_st () = Svc.St(1) // 75
let use_st1 () = Svc().St("a") // 76
let use_e2 () = Svc2().E(1L) // 34
let use_e3 () = Svc2().E("a") // 79
let use_f1 () = Users().Find("a") // 19
let use_f2 () = Users().Find(1) // 22
let use_f3 () = Users().Find(1, true) // 16
let use_f4 () = Users().Find(Cat()) // 23
let use_er () = Err().One("a") // 83
let use_er1 () = let s = Svc() in Err().One(s.Name) // 83
let use_er3 () = Err().Two(1) // 84
let use_er4 () = let x = ref 1 in Err().Three(x) // 85
let use_er5 () = Err().Four() // 86
let use_er6 () = let mutable x = 1 in Err().Four(&x) // 86
