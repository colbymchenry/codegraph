module Shop.Columns

open System

type Wrapper =
    | Plain
    | Optional

    static member Of(optional) = if optional then Optional else Plain

type Held =
    { Kind: Type
      Unit: Type option
      Wrapped: Wrapper }

    static member Create(kind, wrapper, unit) =
        { Kind = kind
          Unit = unit
          Wrapped = wrapper }

    static member Create(kind, optional, unit) =
        Held.Create(kind, Wrapper.Of optional, unit)

type Column =
    { Name: string
      Value: Held }

    static member Create(name, kind, (wrapper: Wrapper), unit) =
        { Name = name
          Value = Held.Create(kind, wrapper, unit) }

    static member Create(name, kind, optional, unit) =
        Column.Create(name, kind, Wrapper.Of optional, unit)

let ofBool () =
    let held = Held.Create(typeof<float>, true, None)
    held.Kind, held.Unit, held.Wrapped

let column () =
    let column = Column.Create("Price", typeof<int>, false, None)
    column.Name, column.Value.Kind, column.Value.Wrapped
