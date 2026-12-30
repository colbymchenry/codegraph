namespace Acme.Far
type Far() = class end
[<AutoOpen>]
module Outer =
    [<AutoOpen>]
    module Inner =
        type Far with
            member _.Nested(x: 'a list) = 8
    type Far with
        member _.Nested(x: 'a) = 10
        member _.Beside(x: 'a list) = 11
        member _.Same(x: 'a list) = 12
        member _.Same(x: 'a) = 13
[<AutoOpen>]
module Second =
    type Far with
        member _.Beside(x: 'a) = 17
        member _.Shut(x: 'a list) = 18
module Shut =
    type Far with
        member _.Shut(x: 'a) = 21
