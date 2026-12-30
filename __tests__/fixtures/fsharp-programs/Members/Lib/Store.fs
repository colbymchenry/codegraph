module Shop.Store

open System

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

[<AttributeUsage(AttributeTargets.All)>]
type NoteAttribute(text: string, size: int) =
    inherit Attribute()
    new(text) = NoteAttribute(text, 0)
    member _.Text = text
    member _.Size = size
    member val Kind = "" with get, set

[<Literal>]
let Reason = "old"

type IStore =
    abstract Find: key: int -> string
    abstract Size: int
    abstract Name: string with get, set

[<AbstractClass>]
type Base(name: string, size: int) =
    let mutable count = size
    let twice n = n * 2
    static let shared = "all"
    do Log.Write name
    new(name) = Base(name, 0)
    member _.Named = name
    member _.Count
        with get () = twice count
        and set value = count <- value
    member _.Item
        with get (i: int) = i + count
    abstract Describe: unit -> string
    default this.Describe() = this.Named
    abstract Load: int -> string
    static member Shared = shared
    static member Create(name) = { new Base(name, 1) with member _.Load n = string n }

type Shelf(name: string, ?depth: int) as this =
    inherit Base(name + "!", defaultArg depth 1)
    let changed = Event<int>()
    do this.Refresh()
    [<CLIEvent>]
    member _.Changed = changed.Publish
    member val Colour = "red" with get, set
    member private _.Notify n = changed.Trigger n
    member self.Refresh() =
        self.Notify self.Count
        Log.Write self.Colour
    override this.Describe() = base.Describe() + this.Colour
    override _.Load(n: int) = string n
    interface IStore with
        member this.Find key = this.Load key
        member _.Size = 1
        member this.Name
            with get () = this.Colour
            and set value = this.Colour <- value
    interface IDisposable with
        member _.Dispose() = Log.Write "gone"

[<Note(Reason)>]
type Marked =
    { [<Note("field", 1)>] Text: string
      [<Note(Reason, 1 + 1)>] Size: int }
    [<Note(Reason, 2)>]
    member this.Whole = this.Text + string this.Size
    static member Empty = { Text = ""; Size = 0 }

type Base with
    member this.Longer(by: int) = this.Named + string by
    static member Default = Shelf "a"