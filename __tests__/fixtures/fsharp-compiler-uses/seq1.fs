module SeqWhile

type Node = { Name: string; Children: Node list }

let elements (n: Node) = n.Children

let descendantsBy includeSelf recurseOnMatch predicate n =
    seq {
        let stack = System.Collections.Generic.Stack<Node * bool>()
        stack.Push((n, includeSelf))

        while stack.Count > 0 do
            let node, considerSelf = stack.Pop()
            let mutable proceed = true

            if considerSelf && predicate node then
                yield node

                if not recurseOnMatch then
                    proceed <- false

            if proceed then
                for element in List.rev (elements node) do
                    stack.Push((element, true))
    }

let names (n: Node) =
    descendantsBy false true (fun _ -> true) n |> Seq.map (fun d -> d.Name)

let pushed n =
    let stack = System.Collections.Generic.Stack<Node * bool>()
    stack.Push((n, true))
    n.Name

let whileYield (n: Node) =
    seq {
        let mutable i = 0
        while i < 3 do
            yield n
            i <- i + 1
    }
    |> Seq.map (fun d -> d.Name)

let ifYield (n: Node) flag =
    seq {
        if flag then
            yield n
    }
    |> Seq.map (fun d -> d.Name)
