module CaseField

type Shape =
    | Circle of radius: float
    | Box of width: float * height: float
    | Dot

type Other =
    | Ring of radius: int

type Row = { radius: string }

exception Broken of code: int * reason: string

let area shape =
    match shape with
    | Circle(radius = r) -> r * r
    | Box(width = w; height = h) -> w * h
    | Dot -> 0.0

let make () = Box(width = 1.0, height = 2.0)
let ring = Ring(radius = 1)
let row = { radius = "r" }
let read (r: Row) = r.radius
let code () = try 0 with Broken(code = c) -> c
let same radius = Circle(radius = radius)
let test radius = id (radius = 1.0)
