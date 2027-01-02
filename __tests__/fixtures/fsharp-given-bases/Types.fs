module Lib.Types
open System
open System.Collections
open System.Runtime.CompilerServices

exception Boom of string
exception Held of code: int * text: string
exception Unequal of (int -> int)
exception Plain
type Refused() = inherit ArgumentException()

type Row = { N: int }
type Fields = { Text: string; At: DateTime; Day: DayOfWeek; Ids: Guid[]; Rows: Row list; Pair: int * Row option; By: Map<int, Row>; Unit: unit }
type Holds<'T> = { Value: 'T }
type OfHeld = { Of: Holds<Row> }
type Phantom<'T> = { Id: int }
type Tag = One | Two of int
type Tree = Leaf | Node of Tree * Tree
type Even = End | More of Odd
and Odd = { Next: Even }
[<Struct>] type Point = { X: int }
[<Struct>] type Place(x: int) = member _.X = x
[<Struct>] type Spot = val A: int
type Mode = A = 1 | B = 2
type Change = delegate of int -> int
[<Measure>] type m
type Length = { Metres: float<m> }

type Runs = { Run: int -> int }
type OfRuns = { Runs: Runs list }
type RunTree = Done | Then of RunTree * (int -> int)
[<Struct>] type Does(f: int -> int) = member _.F = 1
type OfPhantom = { Phantom: Phantom<int -> int> }
type OfBoxed = { Boxed: obj }
type OfTyped = { Typed: Type; Failed: exn; Many: seq<int>; Later: Lazy<int> }
type OfHolds = { Function: Holds<int -> int> }
type OfText = { Built: Holds<Text.StringBuilder> }
type OfClass = { Refused: Refused }
[<NoComparison>] type Uncompared = { NoOrder: int }
[<NoEquality; NoComparison>] type Unequated = { Nothing: int }
[<ReferenceEquality>] type ByReference = { Reference: int }
[<CustomEquality; NoComparison>]
type OwnEquality =
    { Own: int }
    override _.Equals(_) = true
    override _.GetHashCode() = 1
[<CustomEquality; CustomComparison>]
type OwnComparison =
    { Compared: int }
    override _.Equals(_) = true
    override _.GetHashCode() = 1
    interface IComparable with member _.CompareTo(_) = 52
type OfUncompared = { Inner: Uncompared }
type OfUnequated = { Other: Unequated }
type OfByReference = { Refers: ByReference }
type OfOwnComparison = { Compares: OwnComparison }
type OfAsync = { Work: Async<int> }

type ByComparable =
    static member Of(_: IComparable) = 60
    static member Of(_: obj) = 61
type ByStructure =
    static member Of(_: IStructuralEquatable) = 63
    static member Of(_: obj) = 64
type ByOrder =
    static member Of(_: IStructuralComparable) = 66
    static member Of(_: obj) = 67
type ByRow =
    static member Of(_: IComparable<Row>) = 69
    static member Of(_: IEquatable<Tag>) = 70
    static member Of(_: obj) = 71
type ByHolds =
    static member Of(_: IEquatable<Holds<int>>) = 73
    static member Of(_: IEquatable<Holds<string>>) = 74
type ByEnum =
    static member Of(_: Enum) = 76
    static member Of(_: obj) = 77
type ByValue =
    static member Of(_: ValueType) = 79
    static member Of(_: obj) = 80
type ByDelegate =
    static member Of(_: Delegate) = 82
    static member Of(_: obj) = 83
type ByFormat =
    static member Of(_: IFormattable) = 85
    static member Of(_: IDisposable) = 86
    static member Of(_: obj) = 87
type ByTuple =
    static member Of(_: Tuple<int, int>) = 89
    static member Of(_: ITuple) = 90
    static member Of(_: obj) = 91
type ByException =
    static member Of(_: exn) = 93
    static member Of(_: string) = 94
    static member Of(_: obj) = 95
type ByWhat =
    static member Of(_: int) = 97
    static member Of(_: string) = 98

type System.Exception with
    member _.Flat() = 101
type System.IComparable with
    member _.Ordered() = 103
type System.Enum with
    member _.Listed() = 105
type System.ValueType with
    member _.Copied() = 107
type System.Array with
    member _.Counted() = 109
type System.Delegate with
    member _.Called() = 111

[<Extension>]
type Extensions =
    [<Extension>] static member Deep(_: exn) = 115
    [<Extension>] static member Least(_: IComparable) = 116
