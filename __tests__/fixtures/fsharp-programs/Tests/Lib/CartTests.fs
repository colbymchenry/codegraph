module Shop.CartTests

open Checks
open Shop

let private apple = { Name = "apple"; Price = 1.5m; Count = 2 }

[<Fact>]
let ``an empty cart costs nothing`` () = Cart.Empty.Total |> shouldEqual 0m

[<Fact>]
let ``adds a line`` () =
    let cart = Cart.Empty.Add apple
    cart.Total |> shouldEqual 3.0m
    Assert.equal 2 (Cart.size cart)

    match cart.TryFind "apple" with
    | Some line -> Assert.equal line apple
    | None -> failwith "no apple"

[<Fact>]
let ``adds by name`` () =
    let cart =
        Cart.Empty
        |> Cart.add apple
        |> fun cart -> cart.Add("pear", 1m)

    let names = cart.Lines |> List.map (fun line -> line.Name)
    names |> shouldEqual [ "pear"; "apple" ]
    Assert.throws (fun () -> ignore (cart.TryFind "plum").Value)

type ``a cart with two``() =
    let two = { apple with Count = 2 }
    let cart = Cart.Empty.Add(two)

    [<Fact>]
    member _.``has them``() = Assert.isTrue (Cart.size cart = 2)

    [<Fact>]
    member this.``has them still``() = this.``has them`` ()
