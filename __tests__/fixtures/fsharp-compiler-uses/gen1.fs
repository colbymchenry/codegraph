namespace Fx.Gen1
type Base() = class end
type Exact() = inherit Base()
type Sink =
    static member Lift (f, (x: 'R -> 'T, y: 'R -> 'U), m: Exact) = fun a -> f (x a) (y a)
    static member Lift (f, (x, y), m: Exact) = List.map2 f x y
    static member Lift (f, (x: System.Collections.Generic.IEnumerator<_>, y: System.Collections.Generic.IEnumerator<_>), m: Exact) = f x.Current y.Current
    static member Lift (f: 'T -> 'U -> 'V, (x: 'T, y: 'U), m: Base) = f x y
type User =
    static member ViaFunctions (f, (x: 'R -> 'T, y: 'R -> 'U)) = Sink.Lift (f, (x, y), Exact())
    static member ViaLists (f, (x: int list, y: string list)) = Sink.Lift (f, (x, y), Exact())
    static member ViaEnumerators (f, (x: System.Collections.Generic.IEnumerator<_>, y: System.Collections.Generic.IEnumerator<_>)) = Sink.Lift (f, (x, y), Exact())
    static member ViaOptions (f, (x: int option, y: int option)) = Sink.Lift (f, (x, y), Exact())
