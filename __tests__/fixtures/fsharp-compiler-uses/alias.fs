module Alias

type private HeaderEnum = System.Net.HttpRequestHeader
type Text = System.String
type Local = { Name: string }
type LocalAlias = Local

let accept = HeaderEnum.Accept
let join (xs: string list) = Text.Join(",", xs)
let empty = Text.Empty
let pick (h: System.Collections.Generic.Dictionary<HeaderEnum, string>) = h.[HeaderEnum.Accept]
let viaAlias (x: LocalAlias) = x.Name
