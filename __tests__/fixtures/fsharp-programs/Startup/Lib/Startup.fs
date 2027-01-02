module Shop.Startup

open Shop.Goods

let twice n = n * 2
let shout (text: string) = text.ToUpper()

let options = Options()
let sizes = [| 1; 2; 3 |]
let firstSize = ref 0
let size = 3
let name = "shop"

options.Limit <- twice 4
options.Names <- [ for size in sizes -> shout (string size) ]
options.Weight <- 2.5<kg>
firstSize.Value <- twice sizes.[0]
sizes.[1] <- twice 1

options.Limit <-
    let doubled = twice 5
    let halved n = twice n / 4
    halved doubled

{ Size = twice 2; Label = shout "c" }
[ twice 3; twice 4 ]
[| shout "a" |]
twice 1, shout "b"
sizes.[twice 1]

[<assembly: Owner("shop")>]
do options.Names <- [ shout "d" ]

let small (count: int) = box { size count }

let tall =
    box {
        size 12
        label "tall"
    }

let read (reader: Reader) =
    let mutable found = 0
    let isRead = reader.Read("abc", &found, size = 1)
    isRead, found

let opened (reader: Reader) (given: int option) = reader.Open(?size = given, name = "b")

let started (job: Job) = job |> _.Start().AsTask()
let described (job: Job) = job |> _.Describe()
let cut (job: Job) = job |> _.Describe(3)
let names (jobs: Job list) = jobs |> List.map _.Describe()

let explain (work: unit -> int) =
    try
        work () |> string
    with
    | Refused reason as refused ->
        match refused with
        | :? Refused as known when known.IsDetailed -> known.Cut(20)
        | _ -> reason
