namespace Fx.Ext2

type Builder() =
    member _.Zero() = 0

[<AutoOpen>]
module LowPriority =
    type Builder with
        static member Run(x: obj, y: int) = 1
        static member Run(x: string, y: int) = 2
        member this.ViaLow(x: string) = Builder.Run(x, 1)
        member this.ViaLowObj(x: int) = Builder.Run(x, 1)
        member this.LowInferred() = Builder.Run("s" + "t", 1)
        member this.LowInferredObj() = Builder.Run(1 + 2, 1)

[<AutoOpen>]
module HighPriority =
    type Builder with
        static member Run(x: int, y: int) = 3
        member this.ViaHigh(x: int) = Builder.Run(x, 1)
        member this.ViaHighText(x: string) = Builder.Run(x, 1)
        member this.ViaHighObj(x: float) = Builder.Run(x, 1)
        member this.HighInferred() = Builder.Run("s" + "t", 1)
        member this.HighInferredInt() = Builder.Run(1 + 2, 1)
        member this.HighInferredObj() = Builder.Run(1.0 + 2.0, 1)

module Use =
    let a (x: int) = Builder.Run(x, 1)
    let b (x: string) = Builder.Run(x, 1)
    let c (x: float) = Builder.Run(x, 1)
