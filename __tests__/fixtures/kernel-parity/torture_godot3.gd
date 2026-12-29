tool
extends KinematicBody2D

# Godot 3 syntax: export/onready keywords, setget, yield, connect by name.

signal moved(direction)

export var speed = 200
export(int, 0, 10) var level = 1 setget set_level, get_level
export(PackedScene) var scene = preload("res://scene.tscn")
onready var sprite = $Sprite
onready var timer = get_node("Timer")
var velocity = Vector2() setget set_velocity
var health = 100 setget , get_health
remote var remote_value = 0
puppet var puppet_value = 0

const Helper = preload("res://helper.gd")

func _ready():
	connect("moved", self, "_on_moved")
	timer.connect("timeout", self, "_on_timeout", [1], CONNECT_ONESHOT)
	sprite.connect("visibility_changed", self, "_on_visibility")
	yield(get_tree(), "idle_frame")
	emit_signal("moved", Vector2.RIGHT)
	var helper = Helper.new()
	helper.help()
	rpc("remote_method", 1)
	rpc_id(1, "remote_method")

remotesync func remote_method(arg):
	print(arg)

master func master_only():
	pass

func set_level(value):
	level = value
	emit_signal("moved", null)

func get_level():
	return level

func set_velocity(value):
	velocity = value

func get_health():
	return health

func _on_moved(direction):
	.move_and_slide(direction)
