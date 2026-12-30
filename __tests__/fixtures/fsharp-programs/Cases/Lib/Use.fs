module Draw.Use

open Draw.Shapes

let red = Log.Write Red.Name
let mixed = Log.Write(Red.With(Blue).Name)
let blue = Log.Write(Colour.Blue.With(Colour.Red).Name)
let size = Log.Write(Size.Large.Points())
let width = Log.Write Line.width
let dot = Log.Write Dot.Length

let one = Stack<int>.Of 1
let none = Stack<string>.Empty
let next = Log.Write (one.Push 2).Items.Head
let sizes = Stack.Sizes.Head.Points() |> Log.Write
let named = Log.Write (Shapes.Stack<string>.Of "a").Items.Head

let count () =
    let full = Stack<Colour>.Empty.Push(Red).Push Blue
    Log.Write full.Items.Length
    Log.Write full.Items.Head.Name
