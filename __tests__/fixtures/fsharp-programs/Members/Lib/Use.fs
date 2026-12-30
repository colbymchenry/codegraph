module Shop.Use

open Shop.Store

[<Note("a function")>]
let make (depth: int) =
    use shelf = new Shelf("a", depth)
    shelf.Colour <- "blue"
    shelf.Count <- shelf.Count + 1
    shelf.Changed.Add(fun n -> Log.Write n)
    shelf.Refresh()
    Log.Write(shelf.Describe())
    Log.Write shelf.[1]
    Log.Write(shelf[2])
    Log.Write(shelf.Longer 2)
    let store = shelf :> IStore
    store.Name <- store.Find store.Size
    store

let coloured = Shelf("a", Colour = "green")
let wide = Shelf(name = "a", depth = 3)
let created = Base.Create("b").Load 1
let shared = Base.Shared + Base.Default.Named + Marked.Empty.Whole

let made (log: string -> unit) =
    { new IStore with
        member _.Find key = log "a"; string key
        member this.Size = this.Find(1).Length
        member _.Name with get () = "a" and set v = log v
      interface System.IDisposable with
        member _.Dispose() = Log.Write 1 }

let extended =
    { new Shelf("inner") with
        override this.Load n = Log.Write n; this.Named }
