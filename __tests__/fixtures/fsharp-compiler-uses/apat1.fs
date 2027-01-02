module ActivePatternArgs

type Conversions =
    static member AsInteger(text: string) =
        match System.Int32.TryParse text with
        | true, n -> Some n
        | _ -> None

    static member AsFloat (missing: string[]) (strict: bool) (text: string) =
        if strict || missing.Length > 0 then None else Some(float text.Length)

let asLength (text: string) = Some text.Length
let prefix = "ab"

let (|Parse|_|) func (value: string) = func value

let (|StartsWith|_|) (start: string) (value: string) =
    if value.StartsWith start then Some() else None

let (|Wrapped|) (value: string) = value

let classify (value: string) =
    match value with
    | Parse Conversions.AsInteger 0 -> "zero"
    | Parse (Conversions.AsFloat [||] false) _ -> "float"
    | Parse asLength n -> string n
    | StartsWith prefix -> "prefixed"
    | Wrapped(Parse asLength n) -> string n
    | _ -> "other"

let classifyLocally (value: string) (prefix: string) =
    let (|Via|_|) func (text: string) = func text
    let (|Starts|_|) (start: string) (text: string) = if text.StartsWith start then Some() else None
    let asLocal (text: string) = Some text.Length
    match value with
    | Via Conversions.AsInteger 0 -> "zero"
    | Via (Conversions.AsFloat [||] false) _ -> "float"
    | Via asLength n -> string n
    | Via asLocal n -> string (n + 1)
    | Starts prefix -> prefix.ToUpper()
    | Wrapped(Via asLength n) -> string n
    | _ -> "other"
