class_name MapModel
extends RefCounted
var walls: Array[Wall] = []
func add_wall(w: Wall) -> void:
	walls.append(w)
	Bus.notify_changed()
func total() -> float:
	var sum := 0.0
	for w in walls:
		sum += w.area()
	return sum
