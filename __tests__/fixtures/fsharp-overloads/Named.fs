module Named
type Service() =
    static member Put(?x: int) = __LINE__
    static member Put(?x: string) = __LINE__
    static member Run(timeout: int) = __LINE__
    static member Run(timeout: string) = __LINE__
    static member Run(timeout: int, name: string) = __LINE__
    static member Pair(first: int, ?second: int) = __LINE__
    static member Pair(first: int, ?second: string) = __LINE__
    member _.Send(size: int) = __LINE__
    member _.Send(size: string) = __LINE__
let join (a: string) (b: string) = a + b
let sum (a: int, b: int) = a + b
let use_optionInt () = Service.Put(?x = Some 1) // 3
let use_optionText () = Service.Put(?x = Some "a") // 4
let use_optionValue (given: string option) = Service.Put(?x = given) // 4
let use_optionInferred () = (let given = Some 1 in Service.Put(?x = given)) // 3
let use_optionApplied () = Service.Put(?x = Option.map string (Some 5)) // 4
let use_optionPlain () = Service.Put(x = "a") // 4
let use_optionPlainApplied () = Service.Put(x = id 5) // 3
let use_applied () = Service.Run(timeout = id 5) // 5
let use_appliedText () = Service.Run(timeout = string 5) // 6
let use_appliedTwice () = Service.Run(timeout = join "a" "b") // 6
let use_appliedTuple () = Service.Run(timeout = sum (1, 2)) // 5
let use_literal () = Service.Run(timeout = 5) // 5
let use_beside () = Service.Run(timeout = id 5, name = string 5) // 7
let use_second () = Service.Pair(1, ?second = Some "a") // 9
let use_secondInt () = Service.Pair(id 1, ?second = Some 2) // 8
let use_onValue () = Service().Send(size = string 5) // 11
type Stated() =
    static member Run(timeout: int) : string = __LINE__
    static member Run(timeout: string) : string = __LINE__
    static member Run(timeout: int, name: string) : string = __LINE__
let use_besideStated () = Stated.Run(timeout = id 5, name = string 5) // 33
let use_besideLiteral () = Stated.Run(timeout = 5, name = "a") // 33
type Mixed() =
    static member Run(timeout: int) : string = __LINE__
    static member Run(timeout: string) : string = __LINE__
    static member Run(timeout: bool) : string = __LINE__
    static member Check(x: int) : string = __LINE__
    static member Check(x: string) : string = __LINE__
    static member Check(value: bool) : string = __LINE__
    static member Up(x: obj) : string = __LINE__
    static member Up(value: bool) : string = __LINE__
let use_sum () = Service.Run(timeout = 2 + 3) // 5
let use_sumText () = Service.Run(timeout = "a" + "b") // 6
let use_sumApplied () = Service.Run(timeout = id 1 + 2) // 5
let use_sumTwice () = Stated.Run(timeout = 1 + 2 * 3, name = "a" + "b") // 33
let use_sumMixed () = Mixed.Run(timeout = 2 + 3) // 37
let use_sumMixedText () = Mixed.Run(timeout = "a" + string 5) // 38
let use_tested (given: obj) = Mixed.Run(timeout = given :? int) // 39
let use_optionSum () = Service.Put(?x = Some (1 + 2)) // 3
let use_compared () = (let x, y, z = true, true, false in Mixed.Check(x = y && z)) // 42
let use_comparedTwice () = (let x = 1 in Mixed.Check(x = 1 = true)) // 42
let use_named () = Mixed.Check(x = 1) // 40
let use_comparedInParentheses () = (let x = 1 in Mixed.Run(timeout = (x = 1))) // 39
