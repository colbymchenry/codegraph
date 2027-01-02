module App.Use
open Lib
let use_go (b: Base) = b.Go(1) // 6
let use_pi (b: Base) = b.Pi(1) // 8
let use_pp (b: Base) = b.Pp(1) // 10
let use_in (b: Base) = b.In(1) // 12
let use_none (b: Base) = b.None(1) // 14
let use_st () = Base.St(1) // 16
type Heir() =
    inherit Base()
    member this.use_hgo() = this.Go(1) // 5
    member this.use_hpi() = this.Pi(1) // 7
    member this.use_hpp() = this.Pp(1) // 10
    member this.use_hin() = this.In(1) // 12
    member this.use_hst() = Base.St(1) // 15
    member this.use_hother(o: Heir) = o.Go(1) // 5
    member this.use_hown() = Heir.St(1) // 15
type Grand() =
    inherit Heir()
    member this.use_ggo() = this.Go(1) // 5
let use_after (h: Heir) = h.Go(1) // 6
let use_grand (g: Grand) = g.Go(1) // 6
