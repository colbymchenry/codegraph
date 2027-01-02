module Store.Use

open Store.Cache

let plain = Event "a"
let typed = Event<int>("a", 1)
let guessed = Event<string>("a", "b")
let made = Event.Plain()
let madeTyped = Event<int>("b", 1)
let read () =
    Log.Write typed.Value
    Log.Write guessed.Value
    Log.Write typed.Name
    Log.Write madeTyped.Value
    Log.Write made.Name

let cache = Cache<string, int>.Default
let fetch () =
    cache.Set("a", 1)
    Log.Write(cache.Get "a")
    let names = Cache<int, string>()
    Log.Write(names.GetOrAdd(1, string))
    Log.Write(names.GetOrAdd(2, (fun n -> string (n + 1))))

let chain = Length().Then(Show<int>())
let handled = Log.Write(chain.Handle "abc")
let counted = Log.Write(Length().Handle "abc")
let created = create<Event<string>> (fun () -> Event<string>("a", "b"))
let value = Log.Write created.Value
let largest = Log.Write(sized [ 1; 2 ])
