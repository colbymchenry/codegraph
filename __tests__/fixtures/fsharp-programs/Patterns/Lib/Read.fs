module Draw.Read

open Draw.Shape
open Draw.Shape.Colours

let cases shape =
    match shape with
    | Empty -> Log.Write 0
    | Circle radius -> Log.Write radius
    | Box(width, height) when width = height -> Log.Write(width + height)
    | Box(width = w) -> Log.Write w
    | Label(text, { Width = w }) -> Log.Write text; Log.Write w
    | Group [] -> Log.Write 0
    | Group [ one ] -> Log.Write one
    | Group(first :: rest) -> Log.Write first; Log.Write rest

let either shape =
    match shape with
    | Circle size | Box(size, _) -> Log.Write size
    | Label(at = { Height = h } as place) -> Log.Write h; Log.Write place
    | Shape.Empty | Group _ as other -> Log.Write other

let qualified colour =
    match colour with
    | Colour.Red -> Log.Write 1
    | Colours.Named(name, _) -> Log.Write name

let sizes (size: Size) { Width = width; Height = height } =
    let { Width = w } = size
    Log.Write w
    Log.Write(width * height)

let numbers n =
    match n with
    | Even -> Log.Write "even"
    | Odd -> Log.Write "odd"

let parts n text =
    match n, text with
    | Positive p, Trimmed t -> Log.Write p; Log.Write t
    | DividedBy 3 third, _ -> Log.Write third
    | 0, null -> Log.Write 0
    | _, "a" -> Log.Write "a"
    | _ -> ()

let boxed (value: obj) =
    match value with
    | null -> Log.Write "null"
    | :? string as s -> Log.Write s
    | :? int -> Log.Write 1
    | :? Shape as shape -> Log.Write shape
    | _ -> ()

let many (items: int[]) (pair: struct (int * string)) =
    match items with
    | [| one |] -> Log.Write one
    | [| first; _ |] -> Log.Write first
    | _ -> ()
    match pair with
    | struct (1, name) -> Log.Write name
    | struct (n, _) -> Log.Write n
    let (Circle r | Box(r, _)) = Circle 1.0 in Log.Write r

let failing () =
    try
        raise (TooBig(1, "a"))
    with
    | TooBig(size, name) -> Log.Write size; Log.Write name
    | :? System.InvalidOperationException as e -> Log.Write e.Message
    | Failure message -> Log.Write message

let byFunction =
    function
    | Circle r -> Log.Write r
    | Label(text = t) -> Log.Write t
    | _ -> ()

let inLambda =
    List.iter (fun (name, size) -> Log.Write(name: string); Log.Write(size: float))

let optional (value: Size option) =
    match value with
    | Some { Width = w; Height = 1.0 } -> Log.Write w
    | Some size -> Log.Write size
    | None -> ()
