module SeqYield

type Item(name: string) =
    member _.Label = name
    member _.Kids: Item list = []

let walk (root: Item) =
    seq {
        let stack = System.Collections.Generic.Stack<Item>()
        stack.Push root

        while stack.Count > 0 do
            let item = stack.Pop()

            if item.Label <> "" then
                yield item

            for kid in item.Kids do
                stack.Push kid
    }

let labels (root: Item) =
    walk root |> Seq.map (fun item -> item.Label)

let conditional (item: Item) =
    seq {
        if item.Label <> "" then
            yield item
    }

let firstLabel (item: Item) =
    conditional item |> Seq.map (fun i -> i.Label) |> Seq.tryHead

let listed (item: Item) =
    [ for kid in item.Kids do
          if kid.Label <> "" then
              yield kid ]

let listedLabels (item: Item) =
    listed item |> List.map (fun kid -> kid.Label)
