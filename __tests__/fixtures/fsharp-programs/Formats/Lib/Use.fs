module Text.Use

open Text.Show

let single () =
    let flag = sprintf "%b"
    ignore (Show.With flag)
    let text = sprintf "%s"
    ignore (Show.With text)
    let letter = sprintf "%c"
    ignore (Show.With letter)
    let money = sprintf "%M"
    ignore (Show.With money)
    let percent = sprintf "100%% %s"
    ignore (Show.With percent)
    let escaped = sprintf "\t%s\n"
    ignore (Show.With escaped)

let several () =
    let whole = sprintf "%d %s"
    ignore (Show.Pair whole)
    let signed = sprintf "%i %s"
    ignore (Show.Pair signed)
    let unsigned = sprintf "%u %s"
    ignore (Show.Pair unsigned)
    let hex = sprintf "%x %s"
    ignore (Show.Pair hex)
    let capitals = sprintf "%X %s"
    ignore (Show.Pair capitals)
    let octal = sprintf "%o %s"
    ignore (Show.Pair octal)
    let binary = sprintf "%B %s"
    ignore (Show.Pair binary)
    let small = sprintf "%e %s"
    ignore (Show.Pair small)
    let large = sprintf "%E %s"
    ignore (Show.Pair large)
    let decimals = sprintf "%f %s"
    ignore (Show.Pair decimals)
    let others = sprintf "%F %s"
    ignore (Show.Pair others)
    let general = sprintf "%g %s"
    ignore (Show.Pair general)
    let shortest = sprintf "%G %s"
    ignore (Show.Pair shortest)
    let hundredths = sprintf "%.2f %s"
    ignore (Show.Pair hundredths)
    let padded = sprintf "%05d %s"
    ignore (Show.Pair padded)
    let numbered = sprintf "\065%d %s"
    ignore (Show.Pair numbered)

let pairs () =
    let first: string -> int -> string = sprintf "%A %d"
    let second = sprintf "%d %s"
    ignore (Show.Pair first)
    ignore (Show.Pair second)
    let third: string -> int -> string = sprintf "%O %d"
    ignore (Show.Pair third)

let whole = Show.Text(sprintf "%s=%d" "a" 1)
let waits = Show.Text(sprintf "%s=%s" "a")
let joined = Show.Text $"{whole} of {waits}"
let typed = Show.Text $"%d{whole} of %s{string waits}"
let failed () = Show.Text(failwithf "no %s" "a": string)
let raw = Show.Text """a "quoted" %d text"""
let verbatim = Show.Text @"c:\temp\%s"
let bytes = Show.Text("abc"B.Length)
