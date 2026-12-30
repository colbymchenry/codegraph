module Templates

type Logger() =
    member _.Info(s: string) = ()

type Point = { X: int; Y: int }

let named (p: Point) = string p.X

let css (margin: int) = $$"""body { margin: {{margin}}px; }"""

let payload (log: Logger) (id: int) (p: Point) =
    log.Info "payload"
    $$"""
    { "id": {{id}}, "name": "{{named p}}", "note": "", "at": { "x": {{ p.X }} } }
    """

let price (value: float) = $$"""{ "price": {{value:F2}}, "wide": {{value,10}} }"""

let braces (id: int) = $$"""{{{id}}}"""

let handlebars (id: int) = $$$"""{ "t": "{{ title }}", "id": {{{id}}} }"""

let many (ids: int list) =
    $$"""
    { "ids": [ {{ids |> List.map (fun i -> named { X = i; Y = i }) |> String.concat ","}} ],
      "kind": "{{if ids.IsEmpty then "none" else "some"}}" }
    """
    |> String.length

let overLines (p: Point) =
    $$"""
    x={{
        p
        |> named
    }}
    """

type Page(log: Logger, title: string) =
    member _.Html =
        log.Info title
        $$"""<script>const x = { "a": "{{title}}" };</script>"""
    member page.Size = page.Html.Length

let all (log: Logger) (page: Page) =
    log.Info(css 1 + payload log 1 { X = 1; Y = 2 } + braces 1 + handlebars 1 + price 1.0)
    page.Size + many [ 1; 2 ] + (overLines { X = 1; Y = 2 }).Length
