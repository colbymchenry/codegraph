module Use
open Acme.Far
open Acme.Near
let use_nested (b: Far) = b.Nested [1] // 8
let use_beside (b: Far) = b.Beside [1] // 17
let use_beside_one (b: Far) = b.Beside 1 // 17
let use_same_one (b: Far) = b.Same "a" // 13
let use_shut_closed (b: Far) = b.Shut [1] // 18
let use_go (b: Near) = b.Go [1] // 11
let use_go_one (b: Near) = b.Go 1 // 11
let use_files (b: Near) = b.Files [1] // 19
let use_files_one (b: Near) = b.Files 1 // 19
let use_turned (b: Near) = b.Turned [1] // 20
module Opens =
    open Acme.Far.Shut
    open Acme.Near.Closed
    let use_shut (b: Far) = b.Shut [1] // 21
    let use_go_closed (b: Near) = b.Go [1] // 24
    let use_files_closed (b: Near) = b.Files [1] // 19
    module Again =
        open Acme.Near
        let use_go_again (b: Near) = b.Go [1] // 11
