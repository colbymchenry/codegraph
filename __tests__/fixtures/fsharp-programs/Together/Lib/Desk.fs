namespace Shop

type Money =
    { Amount: decimal }

    member this.Show() = string this.Amount

type Ticket =
    { Code: string }

    member this.Show() = this.Code

[<AbstractClass>]
type Desk() =
    abstract Serve: int -> Ticket

type Office(first) =
    inherit Desk()
    member this.Serves() = this.Serve(1).Show()

    member this.Price(days) =
        if days = 0 then { Amount = 1m } else this.Discounted(days - 1)

    member this.Discounted(days) =
        if days > 7 then
            ignore (this.Price(0).Show())

        this.Price(days - 1)

    member this.Told() = this.Price(1).Show() + this.Discounted(2).Show()
    member this.Same(x) = this.Checked(x)
    member this.Checked(x) = x

    member this.Both() =
        this.Checked({ Code = "x" }).Show() + this.Same({ Amount = 2m }).Show()

    member val Held = { Code = first }
    member this.Holds() = this.Held.Show()
    override this.Serve(n) = { Code = first + string n }
    member this.Opening() = this.Follow({ Code = first })
    member this.Follow(ticket) = if ticket.Code = "" then ticket else this.Follow({ Code = "" })
    member this.Closing() = this.Follow({ Code = "z" }).Show()

type Reader(depth: int) =
    member this.Read(line) =
        if line = depth then { Code = "a" } else Writer(line).Write(line)

    member this.Text() = this.Read(1).Show()

and Writer(depth: int) =
    member this.Write(line) = Reader(depth).Read(line - 1)
    member this.Text() = this.Write(1).Show()
