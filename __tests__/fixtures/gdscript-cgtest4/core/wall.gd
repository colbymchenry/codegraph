class_name Wall
extends Shape
var length: float = 1.0
static func make(l: float) -> Wall:
	var w := Wall.new()
	w.length = l
	return w
func area() -> float:
	return length
