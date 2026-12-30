module DynUse

open Lib
open Lib.Dynamic

let title (doc: Doc) = doc?title.AsText()
let nested (doc: Doc) = doc?head?title.AsText()
let trimmed (doc: Doc) = doc?title.AsText().Trim([| '"' |]).Trim()
let both (doc: Doc) = [ doc?code.AsText(), doc?name.AsText() ]
let plain (doc: Doc) = doc?title
