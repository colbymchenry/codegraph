module Lib.People

open Low

type Store() =
    interface IStore with
        member _.Find key = Person("a" + string key)

let person = Person("a", Age = 3)
let older = person.Older 1
let named = person.Older "b"
let made = Person.Make "c"
let hidden = person.Hidden()
let twice = person.Twice()
let mode = Mode.Slow
let isSlow = (mode = Mode.Slow)

let rename (p: Person) =
    p.Name <- "d"
    p.Age <- p.Older(by = 2)
    p

let find (store: IStore) = store.Find 1
let found = find (Store())

type Kid(name) =
    inherit Person(name)
    member this.Next() = this.Older 1