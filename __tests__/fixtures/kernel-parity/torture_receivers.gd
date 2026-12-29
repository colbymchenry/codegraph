class_name Receivers
extends Node

# Receiver typing past #3225's first cut: constructors, parameter defaults,
# typed collections, reassignment, `:=`, type tests, Callables held and named
# by string, builtins and loaded files.

signal fired(n)
signal done

const Wall = preload("res://core/wall.gd")
const POINT = preload("res://point.tscn")
const EMPTY = preload("")

@export var walls: Array[Wall] = []
@export_range(0, 10) var count := 3
@onready @export var both = $Panel
static var shared: Battle
static var made_static = Battle.new()
var by_key: Dictionary[StringName,  Wall] = {}
var nested: Dictionary[ String , Array[Wall] ] = {}
var kept = Battle.new()
var reassigned = Battle.new()
var nulled = Battle.new()
var plain_member = Battle.new()
var service: Service
var undo := func(): pass

## The constructor's doc
@warning_ignore("unused")
func _init(a = make(), b := Wall.new(), c: int = clamp(1, 0, 2), d: Battle = Battle.new()) -> void:
	a.plan()
	b.build()
	d.plan()
	_ready_like()
	super()

static func _static_helper(x := Vector2(), y = str(1)) -> Dictionary[ String, int ]:
	return {}

func make() -> Battle:
	return Battle.new()

func _ready_like() -> void:
	walls[0].fire()
	walls.front().fire()
	by_key[&"a"].fire()
	nested["x"][0].fire()
	var w := walls[1]
	w.fire()
	var first = walls[0]
	first.fire()
	for item in walls:
		item.fire()
	for key in by_key:
		key.length()
	for typed: Wall in [1]:
		typed.fire()
	for q in walls.slice(1):
		q.fire()
	self.walls[0].fire()
	(walls[0]).fire()
	(walls[0] as Wall).fire()
	reassigned.plan()
	nulled.plan()
	kept.plan()
	plain_member.plan()
	made_static.plan()

func _assign() -> void:
	reassigned = Other.new()
	nulled = null
	self.kept = Battle.new()
	var plain_member = 1
	plain_member = 2

func reassign_locals(p = Battle.new(), r := Battle.new()) -> void:
	var l = Battle.new()
	l.plan()
	l = Other.new()
	var m := Battle.new()
	m = Other.new()
	m.plan()
	var n = Battle.new()
	n += 1
	n.plan()
	var z = Battle.new()
	z = null
	z.plan()
	var s = Battle.new()
	s = Battle.new()
	s.plan()
	p.plan()
	p = Other.new()
	r.plan()
	r = Other.new()
	var cyc_a = cyc_b.f()
	var cyc_b = cyc_a.g()
	cyc_a.h()

func tests(n, x, list: Array[Node]) -> void:
	if n is Player:
		n.hit()
	elif n is ColorPickerButton:
		n.color_changed.emit()
	else:
		n.hit()
	if n is not Player:
		n.hit()
	if not n is Player:
		n.hit()
	if x and (n is Player):
		n.hit()
	if x or n is Player:
		n.hit()
	if not (n is Types.Inner):
		n.deep()
	if n is Player:
		n = x
		n.hit()
	if n is Player:
		var f := func(n: Node): n.hit()
		f.call(n)
	for o in list:
		if not o is Player:
			# a comment after the leaving statement
			continue
			# and after
		o.hit()
	for o in list:
		if not o is Player or o.is_queued_for_deletion():
			continue
		o.died.connect(_on)
	if not n is Player:
		return
	n.hit()
	if not n is Player:
		print(1)
		return
	else:
		pass
	n.hit()
	if !(n is Player):
		return
	n.hit()
	if n is Player && x:
		n.hit()
	if not n is Player and x:
		return
	n.hit()

func callables(u, s: Service, method) -> void:
	u.add_do_method(undo.bind(1))
	u.add_do_method(self.undo.bind(true))
	u.add_do_method(s.undo.bind(false))
	u.add_do_method(service.undo.bind(true))
	u.add_do_method(service.child.undo.bind(true))
	u.add_do_method(service.child.undo.unbind(1))
	u.add_do_method(done.bind(1))
	u.add_do_method(_go.bind(1))
	u.add_do_method(make.bind())
	service.redo.call()
	service.undo.call(true)
	service.child.undo.callv([true])
	self.service.undo.call_deferred(true)
	service.child.call("undo", true)
	service.child.callv("undo", [true])
	service.child.callv(method, [true])
	service.call_deferred(&"later")
	undo.call()
	undo.callv([1])
	undo.callv(method, [true])
	_go.call()
	_go.rpc()
	_go.call_deferred()
	_go.callv([1])
	_go.bind(1)
	_go()
	call("_go")
	call_deferred("_go")
	callv("_go", [])
	call("not a name")
	call("2go")
	call("")
	call("método_ü")
	call("名前")
	s.call("método")
	done.connect(_go)
	done.connect(self._go)
	done.connect(_go.bind(1))
	done.connect(Callable(s, "on_done"))
	done.connect(Callable(service.child, &"on_done"))
	done.connect(Callable(make(), "on_done"))
	done.connect(Callable(self, ""))
	done.connect(func(): _go())
	done.connect(func(v): s.undo(v))
	var held := Callable(s, "undo")
	held.call()
	var l := func(_go: Callable): done.connect(_go)
	for _go in [1]:
		done.connect(_go)
	connect("fired", _on_fired)
	emit_signal("fired")
	s.connect("saved", _on)
	s.emit_signal("saved")
	service.child.connect("saved", _on)
	s.saved.connect(_on)
	s.connect("x", self, "_on")

func builtins() -> void:
	Vector2().normalized()
	Vector2i(1, 2).abs()
	PackedByteArray().resize(4)
	str(1).strip_edges()
	range(3).size()
	print(1)
	self.print(1)
	self.range(3).plan()
	var v := Vector2i()
	v.abs()
	len([]).plan()
	_go().plan()
	preload("res://core/wall.gd").new().build()
	load("res://core/wall.gd").new().build()
	preload("res://point.tscn").instantiate().initiate()
	POINT.instantiate().initiate()
	var p := POINT.instantiate()
	p.initiate()
	preload("").new()
	var e := EMPTY
	e.plan()

func _go():
	pass

func _on(_a = null):
	pass

func _on_fired(_n):
	pass

class Inner:
	var hp: int
	func _init(start := 0, owner_node = Node.new()):
		hp = start
		owner_node.add_child(Node.new())
	static func create() -> Inner:
		return Inner.new()

func with_nested() -> void:
	class BodyInit:
		func _init(v = make()):
			v.plan()
	func _init():
		pass

func with_callable_init() -> void:
	func _init(_go: Callable, kept: Wall, _on = null) -> void:
		done.connect(_go)
		_go.rpc()
		fired.connect(_on)
		kept.build()
