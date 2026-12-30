namespace Acme.Near
type Near() = class end
[<AutoOpen>]
module Low =
    type Near with
        member _.Go(x: 'a list) = 6
        member _.Files(x: 'a list) = 7
[<AutoOpen>]
module High =
    type Near with
        member _.Go(x: 'a) = 11
        member _.Turned(x: 'a) = 12
