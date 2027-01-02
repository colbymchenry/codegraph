module Use

open System.Threading.Tasks

type Tree() =
    interface System.IDisposable with
        member _.Dispose() = ()
type Leaf() =
    member _.Veins = 9
type Sink() =
    member _.Take(_: Tree) = 11
    member _.Take(_: Leaf) = 12
    member _.Take(_: obj) = 13
    member _.Take(_: Tree, _: Leaf) = 14
    member _.Take(_: Leaf, _: Tree) = 15
    member _.Take(_: Tree, _: Leaf, _: Tree) = 16
    member _.Take(_: obj, _: obj, _: obj) = 17

let tree () : Task<Tree> = Task.FromResult(new Tree())
let treeAsync () : Async<Tree> = async { return new Tree() }
let treeValue () : ValueTask<Tree> = ValueTask<Tree>(new Tree())
let leaf () : Task<Leaf> = Task.FromResult(Leaf())
let leafAsync () : Async<Leaf> = async { return Leaf() }
let leafValue () : ValueTask<Leaf> = ValueTask<Leaf>(Leaf())
let nothing () : Task = Task.CompletedTask

type Options() =
    member _.Bind(o: 'a option, f: 'a -> 'b option) = Option.bind f o
    member _.Return(x: 'a) = Some x
let options = Options()

type Lists() =
    member _.Source(t: Task<'a>) : 'a list = [ t.Result ]
    member _.Source(t: Async<'a>) : 'a list = [ Async.RunSynchronously t ]
    member _.Bind(o: 'a list, f: 'a -> 'b list) = List.collect f o
    member _.MergeSources(a: 'a list, b: 'b list) : ('a * 'b) list = List.zip a b
    member _.Return(x: 'a) = [ x ]
let lists = Lists()

type Pairs() =
    member _.Bind2(a: 'a option, b: 'b option, f: 'a * 'b -> 'c option) = Option.map2 (fun x y -> x, y) a b |> Option.bind f
    member _.Return(x: 'a) = Some x
let pairs = Pairs()

let afterDo () = task {
    do! nothing ()
    do! Task.Delay 1
    let! l = leaf ()
    return l }
let together () = task {
    let! t = tree ()
    and! l = leaf ()
    return l, t }
let togetherAsync () = task {
    let! t = treeAsync ()
    and! l = leafAsync ()
    return l, t }
let togetherMixed () = task {
    let! t = treeAsync ()
    and! l = leaf ()
    return l, t }
let togetherValue () = task {
    let! t = treeValue ()
    and! l = leafAsync ()
    return l, t }
let togetherThree () = task {
    let! t = tree ()
    and! l = leaf ()
    and! u = tree ()
    return t, l, u }
let togetherSourced () = lists {
    let! t = tree ()
    and! l = leafAsync ()
    and! u = treeAsync ()
    return t, l, u }
let togetherPairs () = pairs {
    let! t = Some (new Tree())
    and! l = Some (Leaf())
    return l, t }

let use_task (s: Sink) = task { let! t = tree () in return s.Take(t) } // 11
let use_async (s: Sink) = task { let! t = treeAsync () in return s.Take(t) } // 11
let use_value (s: Sink) = task { let! t = treeValue () in return s.Take(t) } // 11
let use_inner (s: Sink) = task { let! t = task { return Leaf() } in return s.Take(t) } // 12
let use_awaited (s: Sink) = task { let! t = (leaf ()).ConfigureAwait(false) in return s.Take(t) } // 12
let use_ofTuple (s: Sink) = task { let! (t, l) = Task.FromResult((new Tree(), Leaf())) in return s.Take(l, t) } // 15
let use_second (s: Sink) = task { let! t = tree () in let! l = leafAsync () in return s.Take(t, l) } // 14
let use_background (s: Sink) = backgroundTask { let! t = leaf () in return s.Take(t) } // 12
let use_disposed (s: Sink) = task { use! t = tree () in return s.Take(t) } // 11
let use_disposedAsync (s: Sink) = task { use! t = treeAsync () in return s.Take(t) } // 11
let use_disposedValue (s: Sink) = task { use! t = treeValue () in return s.Take(t) } // 11
let use_matched (s: Sink) = task { match! leaf () with t -> return s.Take(t) } // 12
let use_matchedAsync (s: Sink) = task { match! leafAsync () with t -> return s.Take(t) } // 12
let use_matchedValue (s: Sink) = task { match! leafValue () with t -> return s.Take(t) } // 12
let use_returnedFrom (s: Sink) = s.Take((task { return! tree () }).Result) // 11
let use_returnedFromAsync (s: Sink) = s.Take((task { return! leafAsync () }).Result) // 12
let use_returnedFromValue (s: Sink) = s.Take((task { return! leafValue () }).Result) // 12
let use_inAsync (s: Sink) = async { let! t = treeAsync () in return s.Take(t) } // 11
let use_disposedInAsync (s: Sink) = async { use! t = treeAsync () in return s.Take(t) } // 11
let use_matchedInAsync (s: Sink) = async { match! leafAsync () with t -> return s.Take(t) } // 12
let use_ownBuilder (s: Sink) = options { let! t = Some (new Tree()) in return s.Take(t) } // 11
let use_matchedInOwn (s: Sink) = options { match! Some (Leaf()) with t -> return s.Take(t) } // 12
let use_sourceOfTask (s: Sink) = lists { let! t = tree () in return s.Take(t) } // 11
let use_sourceOfAsync (s: Sink) = lists { let! t = leafAsync () in return s.Take(t) } // 12
let use_afterDo (s: Sink) = s.Take((afterDo ()).Result) // 12
let use_together (s: Sink) = let l, t = (together ()).Result in s.Take(l, t) // 15
let use_togetherAsync (s: Sink) = let l, t = (togetherAsync ()).Result in s.Take(l, t) // 15
let use_togetherMixed (s: Sink) = let l, t = (togetherMixed ()).Result in s.Take(l, t) // 15
let use_togetherValue (s: Sink) = let l, t = (togetherValue ()).Result in s.Take(l, t) // 15
let use_togetherThree (s: Sink) = let t, l, u = (togetherThree ()).Result in s.Take(t, l, u) // 16
let use_togetherSourced (s: Sink) = let t, l, u = List.head (togetherSourced ()) in s.Take(t, l, u) // 16
let use_togetherPairs (s: Sink) = let l, t = (togetherPairs ()).Value in s.Take(l, t) // 15

[<AutoOpen>]
module Added =
    type TaskBuilderBase with
        member _.Bind(o: Tree list, f: Leaf -> TaskCode<'a, 'b>) : TaskCode<'a, 'b> = f (Leaf())

let use_added (s: Sink) = task { let! t = [ new Tree() ] in return s.Take(t) } // 12
let use_besideAdded (s: Sink) = task { let! t = tree () in return s.Take(t) } // 11
