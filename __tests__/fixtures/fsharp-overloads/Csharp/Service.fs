namespace Domain

type Money(amount: int) =
    member _.Amount = amount

type Service() =
    static member Put(x: int) = __LINE__
    static member Put(x: string) = __LINE__
    static member Swap(x: string) = __LINE__
    static member Swap(x: int) = __LINE__
    static member Count(x: int) = __LINE__
    static member Count(x: int, y: int) = __LINE__
    static member Real(x: double) = __LINE__
    static member Real(x: float32) = __LINE__
    static member Whole(x: byte) = __LINE__
    static member Whole(x: int64) = __LINE__
    static member Named(x: int) = __LINE__
    static member Named(y: string) = __LINE__
#if FAST
    static member Built(x: int) = __LINE__
#else
    static member Built(x: int) = __LINE__
#endif
    static member Built(x: string) = __LINE__
    static member Pay(x: Money) = __LINE__
    static member Pay(x: string) = __LINE__
    static member Sign(x: char) = __LINE__
    static member Sign(x: decimal) = __LINE__
    static member Sign(x: bool) = __LINE__
    static member Fill(x: byref<int>) = __LINE__
    static member Fill(x: string) = __LINE__
    static member Same(x: int) = Money(1)
    static member Same(x: string) = Money(2)
    member _.Send(x: int) = __LINE__
    member _.Send(x: string) = __LINE__
    member _.Send(x: int, y: string) = __LINE__
    static member Keep(x: 'T) = __LINE__
    static member Keep(x: obj) = __LINE__
    static member Show(x: 'T) = __LINE__
    static member Show(x: string) = __LINE__

type Grandparent() =
    member _.Level(x: bool) = __LINE__

type Parent() =
    inherit Grandparent()
    member _.Level(x: string) = __LINE__
    member _.Put(x: int) = __LINE__
    member _.Wide(x: int) = __LINE__
    member _.Fit(x: int) = __LINE__
    abstract Do: int -> string
    default _.Do(x: int) = __LINE__
    abstract Do: string -> string
    default _.Do(x: string) = __LINE__
    static member Make(x: int) = __LINE__
    static member Spread(x: int) = __LINE__

type Child() =
    inherit Parent()
    member _.Level(x: int) = __LINE__
    member _.Put(x: string) = __LINE__
    member _.Wide(x: int64) = __LINE__
    member _.Fit(x: byte) = __LINE__
    override _.Do(x: int) = __LINE__
    static member Make(x: string) = __LINE__
    static member Spread(x: int64) = __LINE__

type Grandchild() =
    inherit Child()
    override _.Do(x: int) = __LINE__
    member _.Do(x: int64) = __LINE__

type Drawer() =
    member _.Line() = __LINE__

type Shelf() =
    member _.Line() = __LINE__

type Cupboard() =
    member _.Open(x: int) = Drawer()
    static member At(x: int) = Drawer()
    static member At(x: string) = Shelf()

type Wardrobe() =
    inherit Cupboard()
    member _.Open(x: string) = Shelf()

open System
open System.Runtime.InteropServices

type Shape() = class end

type Circle() =
    inherit Shape()

/// Each method beside one that F# would call: C# compares what each argument converts to.
type Widest() =
    static member Write(x: int64) = __LINE__
    static member Write(x: float) = __LINE__
    static member Write(x: obj) = __LINE__
    static member Add(x: 'T) = __LINE__
    static member Add(x: float) = __LINE__
    static member Both(x: int64, y: obj) = __LINE__
    static member Both(x: obj, y: int64) = __LINE__
    static member Both(x: int64, y: int64) = __LINE__

/// The same, declared the other way round.
type Narrowest() =
    static member Write(x: obj) = __LINE__
    static member Write(x: float) = __LINE__
    static member Write(x: int64) = __LINE__
    static member Add(x: float) = __LINE__
    static member Add(x: 'T) = __LINE__

type Counts() =
    static member Sign(x: uint64) = __LINE__
    static member Sign(x: int64) = __LINE__
    static member Real(x: decimal) = __LINE__
    static member Real(x: obj) = __LINE__
    static member Maybe(x: Nullable<int64>) = __LINE__
    static member Maybe(x: obj) = __LINE__
    static member Item(x: 'T, y: 'T) = __LINE__
    static member Item(x: obj, y: obj) = __LINE__

type Rest() =
    static member Many([<ParamArray>] x: int[]) = __LINE__
    static member Many(x: obj) = __LINE__
    static member Some(x: int64, [<ParamArray>] y: obj[]) = __LINE__
    static member Some(x: obj) = __LINE__
    static member Fewer(x: obj, y: obj, [<ParamArray>] z: obj[]) = __LINE__
    static member Fewer(x: obj, [<ParamArray>] y: obj[]) = __LINE__
    static member Kind([<ParamArray>] x: 'T[]) = __LINE__
    static member Kind([<ParamArray>] x: string[]) = __LINE__

type Defaults() =
    static member Left(x: int, [<Optional; DefaultParameterValue(1)>] y: int) = __LINE__
    static member Left(x: int64) = __LINE__
    static member Same(x: string, [<Optional; DefaultParameterValue(1)>] y: int) = __LINE__
    static member Same(x: string) = __LINE__
    static member Generic(x: string, [<Optional; DefaultParameterValue(1)>] y: int) = __LINE__
    static member Generic(x: 'T) = __LINE__
    static member OfFsharp(x: string, ?y: int) = __LINE__
    static member OfFsharp(x: obj) = __LINE__

type Wrapped(x: int) =
    static member op_Implicit(x: Wrapped) : int = 1

type Values() =
    static member Figure(x: Shape) = __LINE__
    static member Figure(x: obj) = __LINE__
    static member Items(x: obj[]) = __LINE__
    static member Items(x: string) = __LINE__
    static member Operator(x: float) = __LINE__
    static member Operator(x: string) = __LINE__
    static member Option(x: int option) = __LINE__
    static member Option(x: string) = __LINE__
    static member Read(x: inref<int>) = __LINE__
    static member Read(x: string) = __LINE__

[<AllowNullLiteral>]
type Near() =
    member _.Equals(x: Shape) = __LINE__
    abstract Say: obj -> string
    default _.Say(x: obj) = __LINE__

type Nearer() =
    inherit Near()
    override _.Say(x: obj) = __LINE__
    member _.Say(x: int64) = __LINE__

/// One method for each type an argument can be known to be of.
type Given() =
    static member Of(x: int) = __LINE__
    static member Of(x: int64) = __LINE__
    static member Of(x: uint32) = __LINE__
    static member Of(x: uint64) = __LINE__
    static member Of(x: byte) = __LINE__
    static member Of(x: float) = __LINE__
    static member Of(x: decimal) = __LINE__
    static member Of(x: bool) = __LINE__
    static member Of(x: string) = __LINE__
    static member Of(x: Nullable<int>) = __LINE__
    static member Of(x: int[]) = __LINE__
    static member Of(x: System.Collections.Generic.List<Shape>) = __LINE__
    static member Of(x: Type) = __LINE__
    static member Of(x: Circle) = __LINE__
    static member Of(x: Shape) = __LINE__
    static member Of(x: obj) = __LINE__
    static member Fits(x: byte) = __LINE__
    static member Fits(x: obj) = __LINE__
    static member Signed(x: sbyte) = __LINE__
    static member Signed(x: uint32) = __LINE__
    static member Signed(x: string) = __LINE__

/// Called on a value of another type.
[<System.Runtime.CompilerServices.Extension>]
type Extensions =
    [<System.Runtime.CompilerServices.Extension>] static member Line(x: Money) = __LINE__
    [<System.Runtime.CompilerServices.Extension>] static member Line(x: string) = __LINE__
    [<System.Runtime.CompilerServices.Extension>] static member Line(x: obj) = __LINE__
    [<System.Runtime.CompilerServices.Extension>] static member Line(x: Money, by: int) = __LINE__

/// Tuples of more items than one `System.Tuple` holds.
type Long() =
    static member Of(x: int * int * int * int * int * int * int * int) = __LINE__
    static member Of(x: int * int * int * int * int * int * int * string) = __LINE__

/// Interfaces, which no `op_Implicit` converts to or from.
type IMark = interface end
type Mark() = interface IMark
type Marked() =
    static member op_Implicit(x: IMark) : Marked = Marked()
    static member op_Implicit(x: Marked) : IMark = Mark() :> IMark
type Seen() =
    static member Ordered(x: obj) = __LINE__
    static member Ordered(x: System.IComparable) = __LINE__
    static member Boxed(x: obj) = __LINE__
    static member Boxed(x: System.ValueType) = __LINE__
    static member Mark(x: obj) = __LINE__
    static member Mark(x: IMark) = __LINE__
    static member OfMark(x: obj) = __LINE__
    static member OfMark(x: Marked) = __LINE__
/// A type that inherits and does nothing more is an interface.
type INearMark = inherit IMark
type NearMark() = interface INearMark
