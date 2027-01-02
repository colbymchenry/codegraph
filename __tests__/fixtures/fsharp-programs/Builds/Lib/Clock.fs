module Time.Clock

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

#if FAST
let step = 10
let start (at: int) =
    Log.Write at
#else
let step = "slow"
let start (at: int) (name: string) =
    Log.Write name
#endif
    Log.Write step

#if FAST // the quick one
[<System.Obsolete>]
let tick () = step + 1
#else
let tick () = step + "1"
#endif

let shown = """
#if FAST
"""

(* #if FAST
   a comment (* in it "*)" *) *)
let after = Log.Write shown

type Watch() =
#if FAST
    member _.Read() = step
#else
    member _.Read() = step.Length
#endif
    member this.Twice() = this.Read() * 2

#if !FAST && (DEBUG || !TRACE)
let extra = Watch().Twice()
#endif

#if DEBUG
#if FAST
let inner = 1
#else
let inner = "a"
#endif
Log.Write inner
#endif

#if FAST || DEBUG
let either = tick ()
#endif
#if !FAST && !DEBUG
let either = Watch()
#endif