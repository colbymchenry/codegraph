module Bank.App

open Bank

let secret = Log.Write Account.secret
let shown = Log.Write Account.shown
let internal vault = Vault 3
let opened = Log.Write(vault.Open())
let size = Log.Write vault.Size
