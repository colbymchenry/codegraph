namespace Shop.Services

open Shop
open Shop.Customers
open Shop.Domain

type IClock =
    abstract Now: int

type Service(clock: IClock, ?name: string) =
    let name = defaultArg name title
    let mutable status = Active

    let close reason =
        status <- Closed reason
        Log.Write status

    member _.Name = name
    member _.Status = status

    member this.Run(customer: Customer) =
        Log.Write clock.Now
        Log.Write customer
        Log.Write(Customer.rename "b" customer)
        Storage.save customer
        close "done"
        this.Name

module Uses =
    open Shop.Customers.Defaults

    let product = { Id = Id 1; Name = "a"; Price = 1.0 }
    let one = Log.Write limit
    let two = Log.Write Values.limit
    let three = Log.Write product
    let four = Log.Write(Id.value product.Id)
    let five = Log.Write(Id.next product.Id |> Id.value)
    let limit = 4
    let six = Log.Write limit

    let service = Service({ new IClock with member _.Now = 1 })
    let named = Service({ new IClock with member _.Now = 2 }, name = "n")
    let run = service.Run(Customer.create "c")

module After =
    let one = Log.Write limit
    let two = Log.Write title
    let limit = Uses.limit
    let three = Uses.service.Status = Status.Active

    let shadow (limit: string) =
        Log.Write limit
        let limit = String.length limit
        Log.Write limit
        let limit () = Log.Write limit
        limit ()

    let rec loop n =
        let loop' = loop
        if n > 0 then loop' (n - 1) else Log.Write n