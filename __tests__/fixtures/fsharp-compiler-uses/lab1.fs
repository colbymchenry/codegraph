module Fx.Lab1

module Dom =
    type Customer = { Name: string; Email: string }
    type Vendor = { Name: string; Code: int }

    [<RequireQualifiedAccess>]
    type Locked = { Name: string; Key: int }

    type Kept =
        val Name: string
        new(name) = { Name = name }

module Shop =
    type Kept =
        val Title: string
        new(title) = { Title = title }
    type Item = { Label: string; Price: int }
    type Offer = { Label: string; Price: int; Until: int }

let viaModule n = { Dom.Name = n; Dom.Email = "" }
let viaModuleFirst n = { Shop.Label = n; Shop.Price = 1 }
let viaModuleMixed n = { Shop.Until = 3; Shop.Offer.Label = n; Shop.Offer.Price = 1 }
let viaType n = { Dom.Customer.Name = n; Dom.Customer.Email = "" }
let locked n = { Dom.Locked.Name = n; Dom.Locked.Key = 1 }
let matched (x: Dom.Customer) = match x with { Dom.Name = n } -> n

open Dom
open Shop

let plain n = { Name = n; Code = 2 }
let latest n = { Label = n; Price = 2 }
let halfQualified n = { Label = n; Shop.Price = 2 }
let copied (c: Customer) = { c with Name = "x" }
let kept (k: Dom.Kept) = k.Name
let exact n = { Label = n; Price = 2; Until = 3 }
let unpacked x = match x with { Label = l; Price = _ } -> l
let unpackedLatest x = match x with { Name = n } -> n
let lockedOpen n = { Locked.Name = n; Locked.Key = 1 }
let typeOpen n = { Customer.Name = n; Email = "" }
