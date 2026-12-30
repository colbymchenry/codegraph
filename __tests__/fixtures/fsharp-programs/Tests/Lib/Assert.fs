namespace Checks

open System

[<AttributeUsage(AttributeTargets.Method)>]
type FactAttribute() =
    inherit Attribute()

module Assert =
    let equal (expected: 'a) (actual: 'a) = if expected <> actual then failwithf "%A" actual
    let isTrue (value: bool) = equal true value

    let throws (run: unit -> unit) =
        let failed =
            try
                run ()
                false
            with _ ->
                true

        isTrue failed

[<AutoOpen>]
module Infix =
    let (|Is|_|) expected actual = if expected = actual then Some() else None
    let shouldEqual expected actual = Assert.equal expected actual