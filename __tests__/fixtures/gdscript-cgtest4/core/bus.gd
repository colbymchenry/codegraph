extends Node
signal map_changed
func notify_changed() -> void:
	map_changed.emit()
