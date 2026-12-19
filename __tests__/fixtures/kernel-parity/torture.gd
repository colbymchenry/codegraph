@tool
@icon("res://icons/player.svg")
class_name Player extends "res://actors/actor.gd"
## The player: every shape the GDScript walker reads.
## A second doc line.

signal hit(damage: int, source: Node)
signal died
signal state_changed(from, to)

const Bullet = preload("res://bullet.gd")
const Effects := preload("res://effects/effects.tscn")
const EMPTY = preload("")
const MAX_HP: int = 10
const Typed: Script = load("res://typed.gd")
const Spawner = Bullet.new()
const DIRS = [Vector2.UP, Vector2.DOWN]

enum State { IDLE, RUN = 2, JUMP = RUN + 1 }
enum { ANON_A, ANON_B }
enum Flags {
	# a comment inside the enum
	ONE = 1 << 0,
	TWO = 1 << 1,
}

@export var speed: float = 10.0
@export_range(0, 100) var health := 50
@onready var label: Label = $Panel/Label
@onready var unique = %UniqueNode
@onready var quoted = $"Path With Spaces/Child"
@onready var parent_label = get_node("../Sibling/Label")
var hp: int = 3: set = _set_hp, get = _get_hp
var mana := 5:
	set(value):
		mana = clamp(value, 0, MAX_HP)
		mana_changed.emit(mana)
	get:
		return compute_mana()
static var count := 0
var weapon = Bullet.new()
var target: Node2D
var items: Array[Bullet] = []
var callback := func(x): return x * 2
var named_lambda = func helper(a, b):
	return add(a, b)
var é_unicode = "naïve 😀"
var multi = [
	1,
	2,
]

# A plain comment doc
@rpc("any_peer", "call_local")
func _ready() -> void:
	hit.connect(_on_hit)
	died.connect(self._on_died)
	state_changed.connect(_on_state.bind(1))
	connect("died", self, "_on_died_godot3")
	connect("hit", Callable(self, "_on_hit_callable"))
	self.connect("died", _on_died_self)
	target.died.connect(_on_target_died)
	target.hit.emit(3, self)
	emit_signal("died")
	emit_signal("hit", 1, self)
	self.emit_signal("state_changed", 0, 1)
	target.emit_signal("died")
	target.connect("hit", self, "_on_target_hit")
	target.connect("died", _on_target_died, CONNECT_ONE_SHOT)
	target.connect("died", _on_target_died, 4)
	died.connect(_on_died, Object.CONNECT_DEFERRED)
	get_tree().create_timer(1.0).timeout.connect(_on_timeout)
	$Panel/Button.pressed.connect(_on_button)
	var b = Bullet.new()
	b.fire(1)
	weapon.reload()
	self.queue_free()
	super()
	super._ready()
	var f = func(x): return helper2(x)
	get_node("A/B").show()
	get_node_or_null("./C")
	has_node("%D")
	var label2 = $"E/F"
	Autoload.do_thing()
	GameState.score += 1
	_changed.call_deferred()
	call_deferred("method_by_name")
	rpc("remote_method")
	sync_state.rpc(1)
	sync_state.rpc_id(1, 2)
	target.sync_state.rpc(3)
	var effect = Effects.instantiate()
	var loaded = load("res://scenes/level.tscn").instantiate()
	for item in items:
		item.fire(2)
	for i: int in range(3):
		i.abs()
	for child in get_children():
		child.queue_free()
	var arr: Array[Bullet] = []
	for x in arr:
		x.fire(3)
	match State.IDLE:
		State.IDLE:
			idle()
		_:
			pass
	if speed > 0:
		move(speed)
	while false:
		tick()
	await get_tree().process_frame
	return

static func make(a: int, b := 2, c: Bullet = null) -> Player:
	var p = Player.new()
	a.foo()
	c.fire(4)
	return p

func _set_hp(value: int) -> void:
	hp = value
	hit.emit(value, null)

func _get_hp() -> int:
	return hp

func with_nested() -> void:
	# A nested function's doc
	@warning_ignore("unused")
	func inner_fn():
		inner_call()
	## A body class's doc
	@some_annotation
	@other_annotation("x")
	class BodyClass:
		var body_field = 1
		func body_method():
			body_call()
	after_nested()

func long_chain():
	a.b.c.d()
	a().b()
	a[0].b()
	self.x.y()

func multiline_signature(
		first: int,
		second: String = "x"
) -> Dictionary:
	return {}

## Inner class doc
@abstract
class Inner extends Node:
	const INNER_CONST = preload("res://inner.gd")
	signal inner_signal
	var x = 1
	func foo():
		bar()
		x.baz()
		INNER_CONST.new()
		speed.inner()
	class Deeper:
		extends RefCounted
		func deep():
			super()
			INNER_CONST.deep_call()

class Typed2:
	pass

# StringName literals and calls that name their method in a string
func string_names() -> void:
	connect(&"hit", _on_hit_sn)
	emit_signal(&"died")
	emit_signal(&'hit', 2, self)
	self.connect(&"state_changed", _on_state_sn)
	self.emit_signal(&"state_changed", 0, 1)
	target.emit_signal(&"hit", 1)
	target.connect(&"died", self, &"_on_died_sn")
	connect(&"died", Callable(self, &"_on_died_callable_sn"))
	hit.connect(_on_hit_sn.bind(&"tag"))
	get_node(&"A/B")
	call("bare_by_string")
	call(&"bare_by_string_name")
	target.call("method_by_string")
	target.call(&"method_by_string_name", 1)
	self.call_deferred("deferred_by_string")
	weapon.call_deferred(&"deferred_by_string_name")
	_changed.call()
	get_node(^"Panel/Label")
	get_node_or_null(^"Panel/%Unique")
	has_node(^'../Sibling')
	emit_signal(^"died")
	call(^"bare_by_node_path")
	target.call(^"method_by_node_path")
	connect(&'hit', _on_hit_sn)
	target.emit_signal(&'died')
	var handler := Callable(self, &"_on_hit_sn")
	hit.connect(Callable(self, &'_on_died_sn'))
