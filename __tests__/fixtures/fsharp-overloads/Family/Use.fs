module App.Use
open Lib

type Heir() as self =
    inherit Base()
    let use_classFunction x = self.Go(x) // 8
    let use_classValue = (self.Go(1), 2) // 7
    static let use_staticFunction (h: Heir) = h.Go(1) // 8
    static let use_staticValue = Heir().Go(1) // 7
    member this.use_direct() = this.Go(1) // 7
    member this.use_lambda() = fun () -> this.Go(1) // 8
    member this.use_mapped() = [ 1 ] |> List.map (fun i -> this.Go(i)) // 8
    member this.use_matching() = (function | 1 -> this.Go(1) | _ -> "") // 8
    member this.use_inner() = (let f x = this.Go(x) in f 1) // 8
    member this.use_local() = (let v = this.Go(1) in v) // 7
    member this.use_afterLambda() = (let f = fun () -> 1 in this.Go(f ())) // 7
    member this.use_list() = [ this.Go(1) ] // 8
    member this.use_array() = [| this.Go(1) |] // 8
    member this.use_each() = [ for i in 1 .. 2 -> this.Go(i) ] // 8
    member this.use_seq() = seq { yield this.Go(1) } // 8
    member this.use_async() = async { return this.Go(1) } // 8
    member this.use_lazy() = lazy (this.Go(1)) // 8
    member this.use_tuple() = (this.Go(1), 2) // 7
    member this.use_if(b: bool) = if b then this.Go(1) else "" // 7
    member this.use_try() = try this.Go(1) with _ -> "" // 7
    member this.use_text() = $"{this.Go(1)}" // 7
    member this.use_some() = Some(this.Go(1)) // 7
    member this.use_argument() = (fun (x: string) -> x) (this.Go(1)) // 7
    member this.use_objectOfOther() = { new System.Object() with override _.ToString() = this.Go(1) } // 8
    member this.use_objectArgument() = { new Base(this.Go(1)) with override o.Name() = "" } // 7
    member this.use_objectInLambda() = fun () -> { new Base() with override o.Name() = o.Go(1) } // 7
    member this.use_base() = base.Go(1) // 7
    member this.use_property = this.Go(1) // 7
    member this.use_curried (a: int) (b: int) = this.Go(a) // 7
    static member use_static() = Heir().Go(1) // 7
    override this.Name() = this.Go(1)

type Heir with
    member this.use_sameModule() = this.Go(1) // 7

let use_object () = { new Base() with override this.Name() = this.Go(1) } // 7
let use_objectLambda () = { new Base() with override this.Name() = (fun () -> this.Go(1)) () } // 8

module Far =
    type Heir with
        member this.use_otherModule() = this.Go(1) // 8
