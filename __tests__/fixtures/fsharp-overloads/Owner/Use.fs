module App.Use
open Lib
let use_save (x: Par<int>) = x.Save(1.5f, 1) // 6
let use_saves (x: Par<string>) = x.Save(1.5f, 1) // 5
let use_keep (x: Par<int>) = x.Keep(1.5f, 1) // 8
let use_hold (x: Par<int>) = x.Hold(1.5f, 1) // 9
let use_take (x: Par<int>) = x.Take(1.5f) // 12
let use_put (x: Par<int>) = x.Put(1) // 13
let use_puts (x: Par<string>) = x.Put(1) // 14
let use_kid (x: Kid) = x.Put(1) // 13
let use_kids (x: Kid) = x.Save(1.5f, 1) // 6
let use_go (r: Repo) (i: Item) = r.Go(i) // 21
let use_gon (r: Repo) (i: Repo.Item) = r.Go(i) // 20
let use_ho (r: Sub) (i: Item) = r.Ho(i) // 25
let use_hon (r: Sub) (i: Repo.Item) = r.Ho(i) // 24
