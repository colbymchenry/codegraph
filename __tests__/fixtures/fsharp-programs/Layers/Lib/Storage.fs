module Shop.Storage

open System.Collections.Generic
open Shop.Domain

let private items = Dictionary<Id, Customer>()

let title = 1

module Memory =
    let title = "memory"
    let save (customer: Customer) =
        items.[customer.Id] <- customer
        Log.Write title

    module Deep =
        let title = 2
        let show () = Log.Write title

    let show () = Log.Write title

let show () = Log.Write title

module Files =
    open Memory
    let show () = Log.Write title
    let deep () = Deep.show ()

let after () = Log.Write title
let save = Memory.save