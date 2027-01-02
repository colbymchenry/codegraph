module Text.Show

type Level =
    | Low
    | High

type Show =
    static member With(f: bool -> string) = f true
    static member With(f: string -> string) = f "a"
    static member With(f: char -> string) = f 'a'
    static member With(f: decimal -> string) = f 1m
    static member Pair(f: string -> int -> string) = f "a" 1
    static member Pair(f: int -> string -> string) = f 1 "a"
    static member Pair(f: float -> string -> string) = f 1.0 "a"
    static member Text(s: string) = s.Length
    static member Text(n: int) = n
    static member Text(f: string -> string) = (f "a").Length