module App

open Lib

let first (j: Json) = j.Inner().[0].AsText()
let own (j: Json) = j.Own()
let padded (j: Json) = j.Padded(8).Shout()
let viaIndex (j: Json) = j.[0].AsText()
let all (js: Json list) = js |> List.map (fun j -> j.AsText())
let loud = "a".Shout()
