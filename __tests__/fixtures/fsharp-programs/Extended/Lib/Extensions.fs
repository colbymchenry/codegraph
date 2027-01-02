namespace Tools

open System
open System.Runtime.CompilerServices

type Log =
    static member Write(n: int) = ignore n
    static member Write(s: string) = ignore s

type Point = { X: int; Y: int }

module Point =
    let origin = { X = 0; Y = 0 }
    let move dx (point: Point) = { point with X = point.X + dx }

type Point with
    member this.Moved dx = Point.move dx this
    static member Of(x, y) = { X = x; Y = y }

[<AutoOpen>]
module TextExtensions =
    type String with
        member this.Words = this.Split ' '
        member this.Shorten(size: int) = this.Substring(0, size)
        static member Twice(text: string) = text + text

    type System.Collections.Generic.List<'T> with
        member this.AddTwice(item: 'T) =
            this.Add item
            this.Add item

module Lengths =
    type String with
        member this.Shorten(size: string) = this.Substring(0, size.Length)

[<Extension>]
type PointExtensions =
    [<Extension>]
    static member Far(point: Point) = point.X > 100
    [<Extension>]
    static member Far(point: Point, limit: int) = point.X > limit

module List =
    let second items = items |> List.tail |> List.head

module Option =
    let orZero (value: int option) = Option.defaultValue 0 value