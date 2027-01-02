namespace Shop

/// A line of a cart.
type Line =
    { Name: string
      Price: decimal
      Count: int }

    member line.Total = line.Price * decimal line.Count

type Cart private (lines: Line list) =
    static member val Empty = Cart []
    member _.Lines = lines

    member _.Add(line) = Cart(line :: lines)
    member cart.Add(name, price) = cart.Add { Name = name; Price = price; Count = 1 }

    member cart.Total =
        cart.Lines
        |> List.sumBy (fun line -> line.Total)

    member cart.TryFind name =
        cart.Lines |> List.tryFind (fun line -> line.Name = name)

module Cart =
    let add line (cart: Cart) = cart.Add(line = line)

    let rec private count lines =
        match lines with
        | [] -> 0
        | { Count = n } :: rest -> n + count rest

    let size (cart: Cart) = count cart.Lines