module Gap4

type Pick =
    static member Of(x: int) = 1
    static member Of(x: string) = 2
    static member Of(x: int -> string) = 3

let pair (x: int) (y: int) : string = string (x + y)

let deeper (a: int) (b: int) =
    let r =
        pair a
          -b
    Pick.Of r
let sameColumn (a: int) (b: int) =
    let r =
        pair a
        -b
    Pick.Of r
let spacedSame (a: int) (b: int) =
    let r =
        a
        - b
    Pick.Of r
let spacedLeft (a: int) (b: int) =
    let r =
          a
        - b
    Pick.Of r
let plusSame (a: int) (b: int) =
    let r =
        pair a
        +b
    Pick.Of r
let inParens (a: int) (b: int) =
    Pick.Of(pair a
            -b)
let inParensDeeper (a: int) (b: int) =
    Pick.Of(pair a
              -b)
