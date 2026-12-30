module TakenApart

type Logger(name: string) =
    member _.Info(s: string) = ()
    member _.Name = name

type Clock() =
    member _.Now = 1

type Pair = { Log: Logger; Clock: Clock }

type Box = Box of Logger

let both () = Logger "a", Clock()
let pair = { Log = Logger "b"; Clock = Clock() }

let first, clock = Logger "c", Clock()
let second, (third, watch) = Logger "d", (Logger "e", Clock())
let struct (fourth, _) = struct (Logger "f", 1)
let { Log = fifth; Clock = timer } = pair
let (Box sixth) = Box(Logger "g")
let (seventh: Logger), size = Logger "h", 1
let eighth, other = both ()
let (ninth, _) as whole = both ()

let useAll () =
    first.Info "a"
    second.Info "b"
    third.Info "c"
    fourth.Info "d"
    fifth.Info "e"
    sixth.Info "f"
    seventh.Info "g"
    eighth.Info "h"
    ninth.Info "i"
    clock.Now + watch.Now + timer.Now + other.Now + size + (snd whole).Now

type Worker(source: Pair) =
    let log, clock = source.Log, source.Clock
    let { Log = spare } = source
    let (backup: Logger), count = Logger "i", 1
    static let shared, tick = Logger "j", Clock()
    member _.Run() =
        log.Info "run"
        spare.Info "spare"
        backup.Info(string count)
        shared.Info "shared"
        clock.Now + tick.Now

let run (worker: Worker) = worker.Run()
