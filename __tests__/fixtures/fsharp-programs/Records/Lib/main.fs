module Main

open Tools
open Tools.Owners

let run () = names (); update 3
let retries = Settings.retries full
do
    run ()
    Log.Write retries
Log.Write "end"
if retries > 1 then Log.Write 1
for i in 1 .. 2 do Log.Write i
