extends Node
const ModelScript = preload("res://core/map_model.gd")
var model: MapModel
func _ready() -> void:
	model = MapModel.new()
	var w: Wall = Wall.make(3.0)
	model.add_wall(w)
	var w2 := Wall.make(2.0)
	print(w2.describe())
	var m2 = ModelScript.new()
	m2.total()
	self.model.total()
	Bus.map_changed.connect(_on_changed)
func _on_changed() -> void:
	pass
