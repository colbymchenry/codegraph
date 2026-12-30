module Town.Moves

open Town.House

let renamed = { plain with Home.Name = "b" }
let named = { plain with Owner.Home.Name = "c" }
let resized (owner: Owner) width = { owner with Home.Glass.Width = width; Age = 4 }
let both (owner: Owner) = { owner with Home.Glass.Width = 1; Home.Glass.Height = 2; Owner.Age = 5 }
let inModule = { plain with House.Owner.Home.Name = "d" }
let settings = { plain.Home with Settings.Name = "e" }
let taller = { settings with Glass.Height = 7 }
let direct = { plain.Home with Settings.Glass.Height = 7 }
let anonymous = {| plain with Weight = 7 |}

let flat (work: unit -> unit) =
    try
        work ()
        { Name = ""; Street = "" }
    with Plain owner as error ->
        match error with
        | :? Plain as known -> known.Flat()
        | _ -> { Name = owner.Home.Name; Street = "" }
