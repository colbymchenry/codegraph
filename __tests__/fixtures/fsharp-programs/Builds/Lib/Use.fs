module Time.Use

open Time.Clock

let run () =
    Log.Write(tick ())
#if FAST
    start 1
#else
    start 1 "a"
#endif
    let watch = Watch()
    watch.Twice()

let quote = '"'
let tab, slash, letter = '\t', '\\', '\u0041'
let ``a name`` = "// not a comment"
let used = Log.Write ``a name``
let path = @"c:\" + "\"#if\""
let both = $"{path} {quote}" // ' "
let last = Log.Write both
let prime' = 1
let next = Log.Write prime'
let generic<'a> (x: 'a) = Log.Write "x"
let ends = generic 'a'
