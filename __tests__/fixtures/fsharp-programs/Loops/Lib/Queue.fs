module Work.Queue

open System
open System.Collections.Generic

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

[<Struct>]
type Job =
    { Name: string
      mutable Tries: int }

type State =
    | Waiting
    | Running of Job
    | Failed of Job * exn

type Message =
    | Add of Job
    | Take of AsyncReplyChannel<Job option>
    | Stop

type Queue() =
    let jobs = Queue<Job>()
    let mutable state = Waiting

    let agent =
        MailboxProcessor.Start(fun inbox ->
            let rec loop count =
                async {
                    match! inbox.Receive() with
                    | Add job ->
                        jobs.Enqueue job
                        Log.Write job.Name
                        return! loop (count + 1)
                    | Take reply ->
                        if jobs.Count = 0 then
                            reply.Reply None
                        else
                            reply.Reply(Some(jobs.Dequeue()))
                        return! loop count
                    | Stop -> Log.Write count
                }

            loop 0)

    member _.Add(name) = agent.Post(Add { Name = name; Tries = 0 })
    member _.Take() = agent.PostAndAsyncReply(fun reply -> Take reply)
    member _.Stop() = agent.Post Stop

    member _.State
        with get () = state
        and set value = state <- value

    interface IDisposable with
        member this.Dispose() = this.Stop()

let rec retry times (work: Job -> unit) (job: Job) =
    try
        work job
        Ok job
    with
    | :? TimeoutException when times > 0 -> retry (times - 1) work { job with Tries = job.Tries + 1 }
    | error -> Error error

let runAll (queue: Queue) work =
    let mutable go = true
    let results = ResizeArray<Result<Job, exn>>()

    while go do
        match queue.Take() |> Async.RunSynchronously with
        | None -> go <- false
        | Some job ->
            queue.State <- Running job

            match retry 3 work job with
            | Ok job as result ->
                Log.Write job.Tries
                results.Add result
            | Error error ->
                queue.State <- Failed(job, error)
                results.Add(Error error)

    for result in results do
        match result with
        | Ok { Name = name; Tries = tries } -> Log.Write $"{name}: {tries}"
        | Error e -> Log.Write e.Message

    results |> Seq.choose (function Ok job -> Some job.Name | Error _ -> None) |> Seq.iter Log.Write

    let ok, bad = results |> Seq.toList |> List.partition (fun r -> match r with Ok _ -> true | _ -> false)
    Log.Write ok.Length
    if not bad.IsEmpty then Log.Write "some failed"
    elif ok.IsEmpty then Log.Write 0
    else ()

let describe state =
    let text =
        match state with
        | Waiting -> "waiting"
        | Running { Name = name } -> name
        | Failed({ Tries = tries }, _) when tries > 3 -> "gone"
        | Failed(job, e) -> job.Name + e.Message

    Log.Write text
    text

let main () =
    use queue = new Queue()
    queue.Add "a"
    queue.Add(name = "b")
    [ for i in 1 .. 3 do
          if i % 2 = 0 then
              yield string i ]
    |> List.iter queue.Add
    let counts = Dictionary<string, int>()
    let count (job: Job) =
        counts.[job.Name] <-
            match counts.TryGetValue job.Name with
            | true, n -> n + 1
            | false, _ -> 1
        Log.Write counts.[job.Name]
    runAll queue count
    queue.State |> describe |> Log.Write
