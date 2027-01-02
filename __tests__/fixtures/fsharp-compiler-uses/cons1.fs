module ConsPatterns

type Prop(name: string) =
    member _.Title = name

type Shape =
    | Top
    | Record of name: string option * fields: Prop list * optional: bool

let firstField (shape: Shape) =
    match shape with
    | Record(Some _, body :: _, false) -> body.Title
    | _ -> ""

let second (props: Prop list) =
    match props with
    | _ :: next :: _ -> next.Title
    | _ -> ""

let paired (value: string * Prop list) =
    match value with
    | _, head :: _ -> head.Title
    | _ -> ""

let wrapped (props: Prop option list) =
    match props with
    | Some first :: _ -> first.Title
    | _ -> ""

let annotated (shape: Shape) : string =
    match shape with
    | Record(_, (head :: _: Prop list), _) -> head.Title
    | _ -> ""

let made () : Prop = Prop "made"

let madeTitle () = made().Title
