namespace Fx.Lam3

type Code<'T> = { Run: unit -> 'T }

type Builder() =
    member _.Return(x: 'T) : Code<'T> = { Run = fun () -> x }

[<AutoOpen>]
module Low =
    type Builder with
        member inline _.Bind< ^M, 'R, 'U when ^M: (member Value: 'R)>(m: ^M, k: 'R -> Code<'U>) : Code<'U> =
            k ((^M: (member Value: 'R) m))

[<AutoOpen>]
module High =
    type Builder with
        member _.Bind(m: 'R option, k: 'R -> Code<'U>) : Code<'U> = k m.Value
        member this.Map(m: 'R option, f) = this.Bind(m, (fun v -> this.Return(f v)))
        member this.Same(m: 'R option) = this.Bind(m, (fun v -> this.Return v))

module Use =
    let builder = Builder()
    let viaOption (m: int option) = builder.Bind(m, (fun v -> builder.Return(v + 1)))
    let viaLazy (m: Lazy<int>) = builder.Bind(m, (fun v -> builder.Return(v + 1)))
