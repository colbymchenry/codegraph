module Shop.Goods

open System.Threading.Tasks

type OwnerAttribute(name: string) =
    inherit System.Attribute()
    member _.Name = name

/// A mass.
[<Measure>]
type kg

let describe (reason: string) = "refused: " + reason

let isLong (reason: string) = reason.Length > 20

exception Refused of reason: string with
    override this.Message = describe this.reason
    member this.IsDetailed = isLong this.reason
    member this.Cut(size: int) = this.reason.Substring(0, size)

type Options() =
    member val Limit = 0 with get, set
    member val Names: string list = [] with get, set
    member val Weight = 0.0<kg> with get, set

type Reader() =
    member _.Read(text: string, value: byref<int>, ?size: int) =
        value <- text.Length + defaultArg size 0
        true
    member _.Open(name: string, ?size: int) = name.Length + defaultArg size 0

type Job(name: string) =
    member _.Describe() = name
    member _.Describe(size: int) = name.Substring(0, size)
    member _.Start() : ValueTask<int> = ValueTask<int>(name.Length)

type Box = { Size: int; Label: string }

type BoxBuilder() =
    member _.Yield(()) = { Size = 0; Label = "" }
    [<CustomOperation "size">]
    member _.Size(box, size: int) = { box with Size = size }
    [<CustomOperation "label">]
    member _.Label(box, label: string) = { box with Label = label }

let box = BoxBuilder()