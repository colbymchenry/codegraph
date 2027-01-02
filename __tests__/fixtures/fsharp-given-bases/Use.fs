module Lib.Use
open Lib.Types

let use_exception () = ByException.Of(Boom "a") // 93
let use_exceptionOfFunction () = ByException.Of(Unequal id) // 93
let use_exceptionAlone () = ByException.Of Plain // 93
let use_exceptionInherited () = ByException.Of(Refused()) // 93
let use_exceptionTyped (x: Boom) = ByException.Of x // 93
let use_exceptionNamed () = let e = Held(1, "a") in ByException.Of e // 93
let use_exceptionCompared () = ByComparable.Of(Boom "a") // 61
let use_exceptionBuilt () = ByStructure.Of(Boom "a") // 64
let use_exceptionStructure (x: Boom) = ByStructure.Of x // 63
let use_exceptionUnequal (x: Unequal) = ByStructure.Of x // 64
let use_exceptionField f = try f () with Held(_, text) -> ByWhat.Of text | _ -> 0 // 98
let use_exceptionFieldNamed f = try f () with Held(code = given) -> ByWhat.Of given | _ -> 0 // 97
let use_exceptionExtended () = (Boom "a").Flat() // 101
let use_exceptionExtendedTyped (x: Boom) = x.Flat() // 101
let use_exceptionExtendedInherited () = (Refused()).Flat() // 101
let use_exceptionExtension () = (Boom "a").Deep() // 115
let use_exceptionExtensionInherited () = (Refused()).Deep() // 115

let use_record (x: Row) = ByComparable.Of x // 60
let use_recordWritten () = ByComparable.Of { N = 1 } // 60
let use_fields (x: Fields) = ByComparable.Of x // 60
let use_holds (x: Holds<int>) = ByComparable.Of x // 60
let use_holdsFunction (x: Holds<int -> int>) = ByComparable.Of x // 60
let use_ofHeld (x: OfHeld) = ByComparable.Of x // 60
let use_union () = ByComparable.Of One // 60
let use_unionCase () = ByComparable.Of(Two 1) // 60
let use_recursive (x: Tree) = ByComparable.Of x // 60
let use_together (x: Even) = ByComparable.Of x // 60
let use_structRecord (x: Point) = ByComparable.Of x // 60
let use_struct () = ByComparable.Of(Place 1) // 60
let use_structFields (x: Spot) = ByComparable.Of x // 60
let use_enum () = ByComparable.Of Mode.A // 60
let use_delegate (x: Change) = ByComparable.Of x // 61
let use_measure (x: Length) = ByComparable.Of x // 60
let use_anonymous () = ByComparable.Of {| N = 1 |} // 61
let use_runs (x: Runs) = ByComparable.Of x // 61
let use_ofRuns (x: OfRuns) = ByComparable.Of x // 61
let use_runTree (x: RunTree) = ByComparable.Of x // 61
let use_does (x: Does) = ByComparable.Of x // 61
let use_ofPhantom (x: OfPhantom) = ByComparable.Of x // 60
let use_ofBoxed (x: OfBoxed) = ByComparable.Of x // 61
let use_ofTyped (x: OfTyped) = ByComparable.Of x // 61
let use_ofHolds (x: OfHolds) = ByComparable.Of x // 61
let use_ofText (x: OfText) = ByComparable.Of x // 61
let use_ofClass (x: OfClass) = ByComparable.Of x // 61
let use_uncompared (x: Uncompared) = ByComparable.Of x // 61
let use_unequated (x: Unequated) = ByComparable.Of x // 61
let use_byReference (x: ByReference) = ByComparable.Of x // 61
let use_ownEquality (x: OwnEquality) = ByComparable.Of x // 61
let use_ownComparison (x: OwnComparison) = ByComparable.Of x // 60
let use_ofUncompared (x: OfUncompared) = ByComparable.Of x // 61
let use_ofUnequated (x: OfUnequated) = ByComparable.Of x // 61
let use_ofByReference (x: OfByReference) = ByComparable.Of x // 61
let use_ofOwnComparison (x: OfOwnComparison) = ByComparable.Of x // 60
let use_ofAsync (x: OfAsync) = ByComparable.Of x // 61

let use_equalRecord (x: Row) = ByStructure.Of x // 63
let use_equalTree (x: Tree) = ByStructure.Of x // 63
let use_equalRuns (x: Runs) = ByStructure.Of x // 64
let use_equalRunTree (x: RunTree) = ByStructure.Of x // 64
let use_equalBoxed (x: OfBoxed) = ByStructure.Of x // 63
let use_equalTyped (x: OfTyped) = ByStructure.Of x // 63
let use_equalHolds (x: OfHolds) = ByStructure.Of x // 64
let use_equalUncompared (x: Uncompared) = ByStructure.Of x // 63
let use_equalUnequated (x: Unequated) = ByStructure.Of x // 64
let use_equalReference (x: ByReference) = ByStructure.Of x // 64
let use_equalOfReference (x: OfByReference) = ByStructure.Of x // 63
let use_equalOwn (x: OwnEquality) = ByStructure.Of x // 64
let use_equalOfUnequated (x: OfUnequated) = ByStructure.Of x // 64
let use_equalEnum () = ByStructure.Of Mode.A // 64
let use_equalAsync (x: OfAsync) = ByStructure.Of x // 64

let use_order (x: Row) = ByOrder.Of x // 66
let use_orderUncompared (x: Uncompared) = ByOrder.Of x // 67
let use_ofItself (x: Row) = ByRow.Of x // 69
let use_ofItselfUnion () = ByRow.Of One // 70
let use_ofItselfOther (x: Point) = ByRow.Of x // 71
let use_ofItselfGeneric (x: Holds<string>) = ByHolds.Of x // 74
let use_enumBase () = ByEnum.Of Mode.B // 76
let use_enumBaseRecord (x: Row) = ByEnum.Of x // 77
let use_valueEnum () = ByValue.Of Mode.B // 79
let use_valueStruct (x: Point) = ByValue.Of x // 79
let use_valueRecord (x: Row) = ByValue.Of x // 80
let use_delegateBase (x: Change) = ByDelegate.Of x // 82
let use_delegateBaseRecord (x: Row) = ByDelegate.Of x // 83
let use_format () = ByFormat.Of Mode.A // 85
let use_formatRecord (x: Row) = ByFormat.Of x // 87

let use_tuple () = let t = (1, 2) in ByComparable.Of t // 60
let use_tupleOfFunction () = let t = (1, id) in ByComparable.Of t // 60
let use_tupleLong () = let t = (1, 2, 3, 4, 5, 6, 7, 8, 9) in ByStructure.Of t // 63
let use_tupleClass () = let t = (1, 2) in ByTuple.Of t // 89
let use_tupleInterface () = let t = ("a", 2) in ByTuple.Of t // 90
let use_tupleExtended () = let t = (1, 2) in t.Ordered() // 103
let use_tupleExtension () = let t = (1, 2) in t.Least() // 116

let use_extendedRecord (x: Row) = x.Ordered() // 103
let use_extendedUnion (x: Tag) = x.Ordered() // 103
let use_extendedEnum (x: Mode) = x.Listed() // 105
let use_extendedValue (x: Point) = x.Copied() // 107
let use_extendedDelegate (x: Change) = x.Called() // 111
let use_extensionRecord (x: Row) = x.Least() // 116

let use_arrayExtended (x: Row[]) = x.Counted() // 109
