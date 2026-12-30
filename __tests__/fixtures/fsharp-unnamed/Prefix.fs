module Acme.Prefix
let (!~) (x: int) = x + 1
let (~~) (x: int) = x + 2
let (~+.) (x: int) = x + 3
let (~-.) (x: int) = x + 4
let (~%%) (x: int) = x + 5
let (!!) (x: int) = x + 6
let (+!) (a: int) (b: int) = a * b
let take (a: int, b: int) = a
type T = { V: int }
let (!.) (x: int) = { V = x }
let use_a1 y = !~y // 2
let use_a2 y = !~ y // 2
let use_a3 y = ~~y // 3
let use_a4 y = +.y // 4
let use_a5 y = -.y // 5
let use_a6 y = %%y // 6
let use_a7 y = (!~) y // 2
let use_a8 y = id (!~y) // 2
let use_a9 y = 1 +! !~y // 2 8
let use_b1 y = [ !~y; ~~y ] // 2 3
let use_b2 f y = f !~y ~~y // 2 3
let use_b3 y = !!y = !~y // 2 7
let use_b4 y = take (!~y, !!y) // 2 7 9
let use_b5 y = (!.y).V // 11
let use_b6 y = y |> (!~) // 2
let use_b7 y = !~(y + 1) // 2
let use_b8 y = !!(!~y) // 2 7
let use_b9 y = !~y, !!y // 2 7
let use_c1 (y: byref<int>) = &y // 
let use_c2 y = -y + -1 // 
let use_c3 (!~) = !~3 // 
let use_c4 y = let (!!) (x: int) = x in !!y // 
let use_c5 y = !~y |> ignore; !!y // 2 7
