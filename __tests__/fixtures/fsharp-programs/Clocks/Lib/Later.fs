namespace Shop

open System
open System.IO
open System.Timers
open System.Threading.Tasks

module Later =
    let full = Log.Write(Path.Combine("a", "b"))
    let extension = Log.Write(Path.GetExtension "a.b")
    let own = Log.Write(Shop.Path.Combine("a", "b"))
    let stop (timer: Timer) : unit = timer.Stop()
    let start (timer: Shop.Timer) = Log.Write(timer.Start())
    let named = Log.Write (Shop.Timer "a").Name
    let made = new Timer(1.0)
    let started: unit = made.Start()
    let wait () = Task.Delay 5
    let isDone (task: Task) = task.IsCompleted
    let title (task: Shop.Task) = Log.Write task.Title
    let label = Log.Write { Title = "a"; Done = true }.Title

    let late (error: exn) =
        match error with
        | :? TimeoutException -> 1
        | _ -> 0

    let raised () : exn = TimeoutException("late", exn "inner")

    let text (error: exn) =
        match error with
        | TimeoutException text -> Log.Write text
        | _ -> ()

    [<Obsolete("now")>]
    let old = 1

    module Inner =
        type Timer() =
            member _.Stop() = "stopped"

        let stopped = Log.Write(Timer().Stop())