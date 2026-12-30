namespace Acme.Near
// The declarations stand on lines the other files declare nothing on.













[<AutoOpen>]
module Last =
    type Near with
        member _.Files(x: 'a) = 19
        member _.Turned(x: 'a list) = 20
module Closed =
    type Near with
        member _.Files(x: 'a list option) = 23
        member _.Go(x: 'a list) = 24
