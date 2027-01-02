module Town.House

type Window = { Width: int; Height: int }

type Settings = { Name: string; Glass: Window }

type Owner = { Home: Settings; Look: Settings; Age: int }

type Address = { Name: string; Street: string }

exception Plain of owner: Owner with
    member this.Flat() = { Name = this.owner.Home.Name; Street = "" }

let wide = { Width = 10; Height = 2 }
let plain = { Home = { Name = "a"; Glass = wide }; Look = { Name = "b"; Glass = wide }; Age = 3 }