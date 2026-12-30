module Text.Quotes

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

let plain = "a \" b"
#if FAST
let after0 = 1
#else
let after0 = "a"
#endif
Log.Write after0
let slash = "\\"
#if FAST
let after1 = 1
#else
let after1 = "a"
#endif
Log.Write after1
let verbatim = @"c:\"
#if FAST
let after2 = 1
#else
let after2 = "a"
#endif
Log.Write after2
let doubled = @"say ""hi"" "
#if FAST
let after3 = 1
#else
let after3 = "a"
#endif
Log.Write after3
let triple = """one " two "" three"""
#if FAST
let after4 = 1
#else
let after4 = "a"
#endif
Log.Write after4
let dollar = $"{1 + 1} \" {{x}}"
#if FAST
let after5 = 1
#else
let after5 = "a"
#endif
Log.Write after5
let both = $@"c:\{1}\"
#if FAST
let after6 = 1
#else
let after6 = "a"
#endif
Log.Write after6
let other = @$"{1}\"
#if FAST
let after7 = 1
#else
let after7 = "a"
#endif
Log.Write after7
let tripled = $"""{"a"} " """
#if FAST
let after8 = 1
#else
let after8 = "a"
#endif
Log.Write after8
let quote = string '"'
#if FAST
let after9 = 1
#else
let after9 = "a"
#endif
Log.Write after9
let escaped = string '\''
#if FAST
let after10 = 1
#else
let after10 = "a"
#endif
Log.Write after10
let backslash = string '\\'
#if FAST
let after11 = 1
#else
let after11 = "a"
#endif
Log.Write after11
let coded = string '\u0022'
#if FAST
let after12 = 1
#else
let after12 = "a"
#endif
Log.Write after12
let letter = string 'a' + string '(' + string '*'
#if FAST
let after13 = 1
#else
let after13 = "a"
#endif
Log.Write after13
let comment = "(*"
#if FAST
let after14 = 1
#else
let after14 = "a"
#endif
Log.Write after14
let slashes = "//"
#if FAST
let after15 = 1
#else
let after15 = "a"
#endif
Log.Write after15
let ``quoted " name`` = "a"
#if FAST
let after16 = 1
#else
let after16 = "a"
#endif
Log.Write after16
let prime' = "a"
#if FAST
let after17 = 1
#else
let after17 = "a"
#endif
Log.Write after17
let empty = ""
#if FAST
let after18 = 1
#else
let after18 = "a"
#endif
Log.Write after18
let bytes = string "a"B.Length
#if FAST
let after19 = 1
#else
let after19 = "a"
#endif
Log.Write after19
let star = ( * ) 2 3 // " not a text
#if FAST
let starred = 1
#else
let starred = "a"
#endif
Log.Write starred
(* a comment (* in another *) with " a text (*) " and 'c' *)
#if FAST
let commented = 1
#else
let commented = "a"
#endif
Log.Write commented
let shown = """
#if FAST
let after = 1
#endif
"""
(*
#if FAST
*)
let generic (x: 'a) (y: 'b) = Log.Write "a"
  #if FAST
let indented = 1
  #else
let indented = "a"
  #endif
Log.Write indented
let last = Log.Write shown
