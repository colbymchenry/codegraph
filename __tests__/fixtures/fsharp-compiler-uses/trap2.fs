namespace Fx.Trap2
type Default3 = class end
type Default2 = class inherit Default3 end
type Default1 = class inherit Default2 end
type Lift =
    inherit Default1
    static member        Lift (f, (x: 'T list, y: 'U list, z: 'V list), _m: Lift) = List.map3 f x y z
    static member inline Lift (f, ((a: 'M, x: 'T), (b: 'M, y: 'U), (c: 'M, z: 'U)), _m: Lift) = (a, b, c), f x y z
    static member inline Lift (f, (struct (a: 'M, x: 'T), struct (b: 'M, y: 'U), struct (c: 'M, z: 'U)), _m: Lift) = struct ((a, b, c), f x y z)
type Lift with
    static member inline Lift (f, (x: ^a, y: ^b, z: ^c), _m: Default3) = ((^a or ^b or ^c): (static member Combine: _ * _ * _ * _ -> _) f, x, y, z)
    static member inline Lift (_, (_: 't when 't: null and 't: struct, _: ^u when ^u: null and ^u: struct, _: ^v when ^v: null and ^v: struct), _m: Default1) = id
    static member inline Lift (f: 'T -> 'U -> 'V -> 'W, (x: ^A, y: ^B, z: ^C), _m: Default1) = ((^A or ^B or ^C): (static member Lift: _ * _ * _ * _ -> _) f, x, y, z)
type Map =
    static member        OfLists (f, (x: 'R list, y: 'S list, z: 'Q list), _m: Map) = Lift.Lift (f, (x, y, z), Unchecked.defaultof<Lift>)
    static member inline OfPairs (f, (x: 'M * 'T, y: 'M * 'U, z: 'M * 'V), _m: Map) = Lift.Lift (f, (x, y, z), Unchecked.defaultof<Lift>)
    static member inline OfPairsOfTwo (f, (x: 'M * 'T, y: 'M * 'U, z: 'M * 'U), _m: Map) = Lift.Lift (f, (x, y, z), Unchecked.defaultof<Lift>)
    static member inline OfStructs (f, (x: struct ('M * 'T), y: struct ('M * 'U), z: struct ('M * 'T)), _m: Map) = Lift.Lift (f, (x, y, z), Unchecked.defaultof<Lift>)
