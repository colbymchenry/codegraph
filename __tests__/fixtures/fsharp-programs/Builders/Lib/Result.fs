module Flow.Result

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type ResultBuilder() =
    member _.Return(x) = Ok x
    member _.ReturnFrom(x: Result<'a, string>) = x
    member _.Bind(x: Result<'a, string>, f: 'a -> Result<'b, string>) = Result.bind f x
    member _.Bind(x: 'a option, f: 'a -> Result<'b, string>) =
        match x with
        | Some x -> f x
        | None -> Error "none"
    member _.Zero() = Ok()
    member _.Delay(f: unit -> Result<'a, string>) = f
    member _.Run(f: unit -> Result<'a, string>) = f ()
    member _.Combine(a: Result<unit, string>, b: unit -> Result<'a, string>) = Result.bind b a
    member _.TryWith(f: unit -> Result<'a, string>, h: exn -> Result<'a, string>) = try f () with e -> h e
    member _.TryFinally(f: unit -> Result<'a, string>, h: unit -> unit) = try f () finally h ()
    member this.Using(x: #System.IDisposable, f) = this.TryFinally((fun () -> f x), (fun () -> x.Dispose()))
    member this.While(test: unit -> bool, body: unit -> Result<unit, string>) =
        if test () then this.Bind(body (), (fun () -> this.While(test, body))) else this.Zero()
    member this.For(items: seq<'a>, body: 'a -> Result<unit, string>) =
        Seq.fold (fun state item -> Result.bind (fun () -> body item) state) (Ok()) items

let result = ResultBuilder()

type Query = { Fields: string list; Limit: int }

type QueryBuilder() =
    member _.Yield(_: unit) = { Fields = []; Limit = 0 }
    member _.Run(q: Query) = q.Limit
    [<CustomOperation("field")>]
    member _.Field(q: Query, name: string) = { q with Fields = name :: q.Fields }
    [<CustomOperation("limit")>]
    member _.Limit(q: Query, n: int) = { q with Limit = n }

let query' = QueryBuilder()