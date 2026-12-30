open System
open Company
open Company.Sales

type Options = { Verbose: bool; Name: string }

let options = { Verbose = true; Name = Args.name }
let print (text: string) = Console.WriteLine text
let count = Args.parse (Environment.GetCommandLineArgs())

if options.Verbose then
    print options.Name

Log.Write count

let total = Orders.total { Total = 12 }
Log.Write total
[ 1; 2 ] |> List.iter Log.Write
exit 0
