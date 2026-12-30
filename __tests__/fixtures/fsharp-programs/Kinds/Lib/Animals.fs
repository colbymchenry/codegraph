module Zoo.Animals

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type INamed =
    abstract Name: string

type IAnimal =
    inherit INamed
    abstract Speak: unit -> string
    abstract Speak: times: int -> string

[<AbstractClass>]
type Animal(name: string) =
    abstract Legs: int
    abstract Eat: string -> unit
    default _.Eat food = Log.Write food
    member _.Weigh() = 1
    member _.Weigh(scale: string) = scale
    member _.Name = name
    interface IAnimal with
        member _.Name = name
        member _.Speak() = "..."
        member this.Speak(times: int) = String.replicate times ((this :> IAnimal).Speak())

type Dog(name) =
    inherit Animal(name)
    let mutable tricks: string list = []
    override _.Legs = 4
    override this.Eat food =
        base.Eat food
        Log.Write this.Legs
    member _.Learn(trick) = tricks <- trick :: tricks
    member _.Tricks = tricks
    member _.Weigh(grams: int) = grams + base.Weigh()

type Puppy() =
    inherit Dog("puppy")
    override _.Legs = base.Legs
    member this.Play() =
        this.Learn "roll"
        this.Eat "milk"
        Log.Write(this.Weigh 2)
        Log.Write(this.Weigh())
        Log.Write(this.Weigh "kitchen")
        this.Tricks |> List.iter Log.Write

type Cage<'T when 'T :> Animal>(animal: 'T) =
    member _.Animal = animal
    member _.Feed() = animal.Eat "hay"