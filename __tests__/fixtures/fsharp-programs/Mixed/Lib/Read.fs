module Lib.Read

open Low
open Lib.People

let settings = Settings()
let first = settings.As<Person>().Older 1
let name = settings.As<Person>().Name
let other = settings.Or(person).Older "b"
let written = settings.Or<Person>(person).Older 2
let all = Settings.First(settings.All<Person>()).Older 1
let some = Settings.First<Person>(settings.All(person, Person.Make "d")).Older "c"
let read = settings.Read(person, fun p -> p.Older 1)

let table = Table<Person>(person)
let row = table.Row(0).Older 1
let one = table.One.Older "d"
let kid = (table.Map(fun p -> Kid p.Name)).Next()
let mode = table.To(Kid "e").One.Next()

let load (from: Settings) =
    let person = from.As<Person>()
    person.Older 1, from.As<Person>().Older "a"
