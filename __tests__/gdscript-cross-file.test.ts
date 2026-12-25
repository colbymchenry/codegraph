/**
 * GDScript cross-file call resolution.
 *
 * Every script is a class (named by `class_name`, or by its file name when it
 * has none), so its methods, `var`s and `const`s have an owner. Member calls
 * carry the receiver's static type — a typed member, a typed or inferred
 * local, a method's `-> T`, an `Array[T]` element, a `preload` alias, an
 * autoload — and resolve onto that class or a class it extends. A receiver
 * whose type the project does not declare (an engine class) resolves to
 * nothing rather than to a same-named method elsewhere.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';

const FIXTURE = path.join(__dirname, 'fixtures', 'gdscript-cgtest4');

let dirs: string[] = [];
let graphs: CodeGraph[] = [];
afterEach(() => {
  // Close before removing: Windows refuses to delete an open database.
  for (const cg of graphs) {
    try { cg.destroy(); } catch { /* already closed */ }
  }
  graphs = [];
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function copyDir(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

interface Indexed {
  cg: CodeGraph;
  /** `source -> target` qualified names of every edge of `kind`. */
  edges(kind: string): string[];
  /** Qualified names of what reaches `qualifiedName` (calls, references, instantiates). */
  callers(qualifiedName: string): string[];
  node(qualifiedName: string): any;
}

async function index(files: Record<string, string>, base?: string): Promise<Indexed> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdscript-resolution-'));
  dirs.push(dir);
  if (base) copyDir(base, dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  const cg = await CodeGraph.init(dir, { silent: true });
  graphs.push(cg);
  await cg.indexAll();
  const db = (cg as any).db.db;
  const node = (qn: string) => db.prepare("SELECT * FROM nodes WHERE qualified_name = ? AND kind != 'file'").get(qn);
  return {
    cg,
    node,
    edges: (kind) =>
      db
        .prepare(
          `SELECT s.qualified_name AS s, t.qualified_name AS t FROM edges e
           JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
           WHERE e.kind = ? ORDER BY s.qualified_name, t.qualified_name`
        )
        .all(kind)
        .map((r: any) => `${r.s} -> ${r.t}`),
    callers: (qn) => {
      const target = node(qn);
      if (!target) throw new Error(`no node ${qn}`);
      return [...new Set(cg.getCallers(target.id).map((c) => c.node.qualifiedName))].sort();
    },
  };
}

const lines = (...l: string[]) => l.join('\n') + '\n';

describe('gdscript resolution: cgtest4 fixture', () => {
  it('links every cross-file call, signal and handler in the fixture', async () => {
    const g = await index({}, FIXTURE);
    expect(g.callers('MapModel::add_wall')).toEqual(['tool::_ready']);
    expect(g.callers('MapModel::total')).toEqual(['tool::_ready']);
    expect(g.callers('Wall::make')).toEqual(['tool::_ready']);
    expect(g.callers('Shape::describe')).toEqual(['tool::_ready']);
    expect(g.callers('bus::notify_changed')).toEqual(['MapModel::add_wall']);
    // Connected in _ready, run by the signal notify_changed emits.
    expect(g.callers('tool::_on_changed')).toEqual(['bus::notify_changed', 'tool::_ready']);
    expect(g.callers('bus::map_changed')).toEqual(['bus::notify_changed', 'tool::_ready']);
    expect(g.callers('Wall::area')).toEqual(['MapModel::total']);
    expect(g.edges('extends')).toEqual(['Wall -> Shape']);
    expect(g.edges('instantiates')).toEqual([
      'Wall::make -> Wall',
      'tool::_ready -> MapModel', // MapModel.new()
      'tool::_ready -> MapModel', // ModelScript.new()
    ]);
  });
});

describe('gdscript resolution', () => {
  it('1. global class_name: static method and .new() with _init', async () => {
    const g = await index({
      'a/item.gd': lines(
        'class_name Item',
        'extends RefCounted',
        'func _init() -> void:',
        '\tpass',
        'static func create() -> Item:',
        '\treturn Item.new()',
      ),
      'b/user.gd': lines(
        'extends Node',
        'func run() -> void:',
        '\tItem.create()',
        '\tItem.new()',
      ),
    });
    expect(g.callers('Item::create')).toEqual(['user::run']);
    expect(g.edges('instantiates')).toEqual([
      'Item::create -> Item',
      'Item::create -> Item::_init',
      'user::run -> Item',
      'user::run -> Item::_init',
    ]);
  });

  it('2. a script without class_name is a class owning its members', async () => {
    const g = await index({
      'tool.gd': lines(
        'extends Node',
        'var count: int = 0',
        'func helper() -> void:',
        '\tpass',
        'func run() -> void:',
        '\thelper()',
        '\tself.helper()',
      ),
    });
    expect(g.node('tool')).toMatchObject({ kind: 'class', file_path: 'tool.gd', start_line: 1 });
    expect(g.node('tool::count')).toMatchObject({ kind: 'field', return_type: 'int' });
    expect(g.node('tool::helper')).toMatchObject({ kind: 'method' });
    expect(g.edges('calls')).toEqual(['tool::run -> tool::helper', 'tool::run -> tool::helper']);
  });

  it('3. typed members: plain, @onready, @export, with and without self', async () => {
    const g = await index({
      'model.gd': lines('class_name Model', 'func save() -> void:', '\tpass'),
      'view.gd': lines('class_name View', 'extends Control', 'func refresh() -> void:', '\tpass'),
      'cfg.gd': lines('class_name Cfg', 'extends Resource', 'func apply() -> void:', '\tpass'),
      'ui.gd': lines(
        'extends Control',
        'var model: Model',
        '@onready var view: View = $Panel/View',
        '@export var cfg: Cfg',
        'func run() -> void:',
        '\tmodel.save()',
        '\tself.view.refresh()',
        '\tview.refresh()',
        '\tself.cfg.apply()',
      ),
    });
    expect(g.callers('Model::save')).toEqual(['ui::run']);
    expect(g.callers('View::refresh')).toEqual(['ui::run']);
    expect(g.callers('Cfg::apply')).toEqual(['ui::run']);
    expect(g.node('ui::view')).toMatchObject({ kind: 'field', return_type: 'View' });
    expect(JSON.parse(g.node('ui::cfg').decorators)).toEqual(['@export']);
  });

  it('4. typed and inferred locals, including a static factory`s -> T', async () => {
    const g = await index({
      'wall.gd': lines(
        'class_name Wall',
        'static func make() -> Wall:',
        '\treturn Wall.new()',
        'func area() -> float:',
        '\treturn 1.0',
      ),
      'other.gd': lines('class_name Other', 'func area() -> float:', '\treturn 2.0'),
      'user.gd': lines(
        'extends Node',
        'func typed(w: Wall) -> void:',
        '\tw.area()',
        'func locals() -> void:',
        '\tvar a: Wall = null',
        '\ta.area()',
        '\tvar b := Wall.new()',
        '\tb.area()',
        '\tvar c := Wall.make()',
        '\tc.area()',
        '\tvar d = Wall.make()',
        '\td.area()',
        '\tWall.make().area()',
      ),
    });
    expect(g.node('Wall::make')).toMatchObject({ return_type: 'Wall', is_static: 1 });
    // Every receiver is a Wall, so `area` never lands on Other's namesake.
    expect(g.edges('calls').filter((e) => e.endsWith('::area'))).toEqual([
      'user::locals -> Wall::area',
      'user::locals -> Wall::area',
      'user::locals -> Wall::area',
      'user::locals -> Wall::area',
      'user::locals -> Wall::area',
      'user::typed -> Wall::area',
    ]);
  });

  it('5. inherited methods through extends by name and by path, and super', async () => {
    const g = await index({
      'project.godot': lines('config_version=5'),
      'shapes/shape.gd': lines(
        'class_name Shape',
        'func describe() -> String:',
        '\treturn ""',
        'func area() -> float:',
        '\treturn 0.0',
      ),
      'shapes/wall.gd': lines(
        'class_name Wall extends Shape',
        'func area() -> float:',
        '\treturn super.area() + 1.0',
      ),
      'shapes/door.gd': lines(
        'extends "res://shapes/wall.gd"',
        'func run() -> void:',
        '\tdescribe()',
        '\tarea()',
      ),
      'user.gd': lines('extends Node', 'func run(w: Wall) -> void:', '\tw.describe()'),
    });
    expect(g.edges('extends')).toEqual(['Wall -> Shape', 'door -> Wall']);
    expect(g.callers('Shape::describe')).toEqual(['door::run', 'user::run']);
    expect(g.callers('Wall::area')).toEqual(['door::run']);
    expect(g.callers('Shape::area')).toEqual(['Wall::area']);
  });

  it('6. autoload singletons from project.godot, script and scene', async () => {
    const g = await index({
      'game/project.godot': lines(
        'config_version=5',
        '',
        '[autoload]',
        '',
        'Bus="*res://core/bus.gd"',
        'Hud="*res://ui/hud.tscn"',
      ),
      'game/core/bus.gd': lines('extends Node', 'signal changed', 'func notify() -> void:', '\tchanged.emit()'),
      'game/ui/hud.tscn': lines(
        '[gd_scene load_steps=2 format=3]',
        '',
        '[ext_resource type="Script" path="res://ui/hud.gd" id="1_a"]',
        '',
        '[node name="Hud" type="CanvasLayer"]',
        'script = ExtResource("1_a")',
      ),
      'game/ui/hud.gd': lines('extends CanvasLayer', 'func flash() -> void:', '\tpass'),
      'game/user.gd': lines(
        'extends Node',
        'func run() -> void:',
        '\tBus.notify()',
        '\tHud.flash()',
        '\tBus.changed.connect(_on_changed)',
        'func _on_changed() -> void:',
        '\tpass',
      ),
    });
    expect(g.callers('bus::notify')).toEqual(['user::run']);
    expect(g.callers('hud::flash')).toEqual(['user::run']);
    expect(g.callers('bus::changed')).toEqual(['bus::notify', 'user::run']);
  });

  it('7. preload / load aliases and their .new()', async () => {
    const g = await index({
      'project.godot': lines('config_version=5'),
      'lib/model.gd': lines('extends RefCounted', 'func total() -> int:', '\treturn 0'),
      'user.gd': lines(
        'extends Node',
        'const Model = preload("res://lib/model.gd")',
        'var held: Model',
        'func run() -> void:',
        '\tvar m = Model.new()',
        '\tm.total()',
        '\tModel.new().total()',
        '\theld.total()',
        '\tvar n := load("res://lib/model.gd").new() as Model',
        '\tn.total()',
        '\tvar o = load("lib/model.gd").new()',
        '\to.total()',
      ),
    });
    expect(g.edges('calls').filter((e) => e.endsWith('::total'))).toEqual(
      Array(5).fill('user::run -> model::total'),
    );
    expect(g.edges('instantiates')).toEqual(Array(4).fill('user::run -> model'));
    // Each load is filed from where it is written and from the file, whose imports list it.
    expect(g.edges('imports')).toEqual([
      'user -> lib/model.gd',
      'user.gd -> lib/model.gd',
      'user.gd -> lib/model.gd',
      'user.gd -> lib/model.gd',
      'user::run -> lib/model.gd',
      'user::run -> lib/model.gd',
    ]);
  });

  it('8. signal handlers connected by Callable, string, bind and Callable()', async () => {
    const g = await index({
      'emitter.gd': lines('class_name Emitter', 'signal fired(x: int)', 'func fire() -> void:', '\tfired.emit(1)'),
      'user.gd': lines(
        'extends Node',
        'signal local_sig',
        'var em: Emitter',
        'func wire() -> void:',
        '\tem.fired.connect(_a)',
        '\tlocal_sig.connect(_b.bind(1))',
        '\tconnect("local_sig", _c)',
        '\tem.connect("fired", Callable(self, "_d"))',
        '\tem.fired.connect(func(x): _e())',
        'func _a(x: int) -> void:',
        '\tpass',
        'func _b(y: int) -> void:',
        '\tpass',
        'func _c() -> void:',
        '\tpass',
        'func _d(x: int) -> void:',
        '\tpass',
        'func _e() -> void:',
        '\tpass',
      ),
    });
    for (const h of ['_b', '_c']) {
      expect(g.callers(`user::${h}`), h).toEqual(['user::wire']);
    }
    // Handlers of Emitter.fired also run when fire() emits it.
    for (const h of ['_a', '_d', '_e']) {
      expect(g.callers(`user::${h}`), h).toEqual(['Emitter::fire', 'user::wire']);
    }
    const synth = g.cg.getCallers(g.node('user::_a').id).find((c) => c.node.name === 'fire')!.edge;
    expect(synth).toMatchObject({ kind: 'calls', provenance: 'heuristic' });
    expect(synth.metadata).toMatchObject({ synthesizedBy: 'gdscript-signal', event: 'fired', registeredAt: 'user.gd:5' });
    expect(g.callers('Emitter::fired')).toEqual(['Emitter::fire', 'user::wire']);
    expect(g.callers('user::local_sig')).toEqual(['user::wire']);
  });

  it('9. loop variables take the element type of Array[T] / Dictionary[K, V]', async () => {
    const g = await index({
      'wall.gd': lines('class_name Wall', 'func area() -> float:', '\treturn 1.0'),
      'key.gd': lines('class_name Key', 'func id() -> int:', '\treturn 1'),
      'user.gd': lines(
        'extends Node',
        'var walls: Array[Wall] = []',
        'var by_key: Dictionary[Key, Wall] = {}',
        'func run(more: Array[Wall]) -> void:',
        '\tfor w in walls:',
        '\t\tw.area()',
        '\tfor m in more:',
        '\t\tm.area()',
        '\tfor k in by_key:',
        '\t\tk.id()',
        '\t\tby_key[k].area()',
        '\twalls[0].area()',
        '\twalls.back().area()',
        '\tfor i: Wall in walls.duplicate():',
        '\t\ti.area()',
      ),
    });
    expect(g.edges('calls').filter((e) => e.endsWith('::area'))).toEqual(Array(6).fill('user::run -> Wall::area'));
    expect(g.callers('Key::id')).toEqual(['user::run']);
  });

  it('inner classes are classes with members of their own', async () => {
    const g = await index({
      'outer.gd': lines(
        'class_name Outer',
        'class Inner extends RefCounted:',
        '\tfunc f() -> int:',
        '\t\treturn 1',
        'func make() -> Inner:',
        '\treturn Inner.new()',
      ),
      'user.gd': lines(
        'extends Node',
        'func run(o: Outer) -> void:',
        '\to.make().f()',
        '\tvar i := Outer.Inner.new()',
        '\ti.f()',
      ),
    });
    expect(g.node('Outer::Inner')).toMatchObject({ kind: 'class', signature: 'extends RefCounted' });
    expect(g.callers('Outer::Inner::f')).toEqual(['user::run']);
    expect(g.edges('calls').filter((e) => e.endsWith('::f'))).toHaveLength(2);
  });

  it('never links engine-typed or untyped receivers to a project namesake', async () => {
    const g = await index({
      'list.gd': lines('class_name MyList', 'func append(x: int) -> void:', '\tpass', 'func clear() -> void:', '\tpass'),
      'user.gd': lines(
        'extends Node',
        'var ints: Array[int] = []',
        'func run(anything, node: Node) -> void:',
        '\tints.append(1)',
        '\tanything.clear()',
        '\tnode.clear()',
        '\tget_tree().quit()',
        '\tprint("x")',
      ),
    });
    expect(g.edges('calls')).toEqual([]);
  });
});

describe('gdscript resolution: review regressions', () => {
  it('an engine-typed signal never lands on a project signal of the same name', async () => {
    const g = await index({
      'countdown.gd': lines('class_name Countdown', 'signal timeout', 'func tick() -> void:', '\ttimeout.emit()'),
      'holder.gd': lines(
        'extends Node',
        'var t: Timer',
        'func wire() -> void:',
        '\tt.timeout.connect(_on_t)',
        '\tget_tree().create_timer(1.0).timeout.connect(_on_t)',
        'func _on_t() -> void:',
        '\tpass',
      ),
    });
    expect(g.callers('Countdown::timeout')).toEqual(['Countdown::tick']);
    expect(g.callers('holder::_on_t')).toEqual(['holder::wire']);
  });

  it('a local is visible only in its own block, loop or lambda', async () => {
    const g = await index({
      'model.gd': lines('class_name MapModel', 'func add_wall() -> void:', '\tpass'),
      'other.gd': lines('class_name Other', 'func add_wall() -> void:', '\tpass', 'func area() -> void:', '\tpass'),
      'user.gd': lines(
        'extends Node',
        'var model: MapModel',
        'var items: Array[Other] = []',
        'func run(flag: bool) -> void:',
        '\tvar cb = func(model: Other): model.area()',
        '\tmodel.add_wall()',
        '\tif flag:',
        '\t\tvar model := Other.new()',
        '\t\tmodel.add_wall()',
        '\tmodel.add_wall()',
        '\tfor it in items:',
        '\t\tit.area()',
      ),
    });
    expect(g.edges('calls').filter((e) => e.endsWith('::add_wall'))).toEqual([
      'user::run -> MapModel::add_wall',
      'user::run -> MapModel::add_wall',
      'user::run -> Other::add_wall',
    ]);
    expect(g.edges('calls').filter((e) => e.endsWith('::area'))).toEqual(Array(2).fill('user::run -> Other::area'));
  });

  it('a preloaded scene is a PackedScene whose instantiate() is its root script', async () => {
    const g = await index({
      'project.godot': lines('config_version=5'),
      'enemy.tscn': lines(
        '[gd_scene load_steps=2 format=3]',
        '[ext_resource type="Script" path="res://enemy.gd" id="1_e"]',
        '[node name="Enemy" type="Node2D"]',
        'script = ExtResource("1_e")',
      ),
      'enemy.gd': lines('class_name Enemy', 'extends Node2D', 'func attack() -> void:', '\tpass', 'func get_state() -> int:', '\treturn 0'),
      'spawner.gd': lines(
        'extends Node',
        'const Scene = preload("res://enemy.tscn")',
        'func spawn() -> void:',
        '\tScene.get_state()',
        '\tvar e = Scene.instantiate()',
        '\te.attack()',
      ),
    });
    expect(g.callers('Enemy::attack')).toEqual(['spawner::spawn']);
    expect(g.callers('Enemy::get_state')).toEqual([]);
  });

  it('a project method named emit or connect is a call, not a signal operation', async () => {
    const g = await index({
      'project.godot': lines('config_version=5', '[autoload]', 'Events="*res://events.gd"'),
      'events.gd': lines('extends Node', 'func emit(evt: String, data) -> void:', '\tpass'),
      'pipe.gd': lines(
        'class_name Pipe',
        'var out: Pipe',
        'func emit(v) -> void:',
        '\tpass',
        'func push(v) -> void:',
        '\tout.emit(v)',
        '\tEvents.emit("died", 1)',
      ),
    });
    expect(g.edges('calls')).toEqual(['Pipe::push -> Pipe::emit', 'Pipe::push -> events::emit']);
    expect(g.edges('references')).toEqual([]);
  });

  it('class_name lookups stay inside their own Godot project', async () => {
    const g = await index({
      'a/project.godot': lines('config_version=5'),
      'a/player.gd': lines('class_name Player', 'func jump() -> void:', '\tpass'),
      'a/main.gd': lines('class_name Hero extends Player', 'var p: Player', 'func run() -> void:', '\tp.jump()', '\tjump()'),
      'b/project.godot': lines('config_version=5'),
      'b/player.gd': lines('class_name Player', 'func jump() -> void:', '\tpass'),
    });
    expect(g.edges('extends')).toEqual(['Hero -> Player']);
    expect(g.edges('calls')).toEqual(['Hero::run -> Player::jump', 'Hero::run -> Player::jump']);
    const jumps = (g.cg as any).db.db
      .prepare(`SELECT DISTINCT t.file_path f FROM edges e JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls'`)
      .all()
      .map((r: any) => r.f);
    expect(jumps).toEqual(['a/player.gd']);
  });

  it('two connects on one line keep their own handlers; a string payload is not a signal', async () => {
    const g = await index({
      'user.gd': lines(
        'extends Node',
        'signal changed',
        'signal other_changed',
        'var payload: int',
        'func wire(sig_var: StringName) -> void:',
        '\tchanged.connect(_on_a); other_changed.connect(_on_b)',
        '\temit_signal(sig_var, "payload")',
        'func emitter() -> void:',
        '\tchanged.emit()',
        'func _on_a() -> void:',
        '\tpass',
        'func _on_b() -> void:',
        '\tpass',
      ),
    });
    expect(g.callers('user::_on_a')).toEqual(['user::emitter', 'user::wire']);
    expect(g.callers('user::_on_b')).toEqual(['user::wire']);
    expect(g.callers('user::payload')).toEqual([]);
    const synth = g.cg.getCallers(g.node('user::_on_a').id).find((c) => c.node.name === 'emitter')!.edge;
    expect(synth.line).toBe(9);
  });
});

// Each case indexes twice (sync, then a fresh copy).
describe('gdscript resolution: incremental sync converges with a full index', { timeout: 30_000 }, () => {
  async function syncedVsFresh(
    files: Record<string, string>,
    edit: (dir: string) => void,
  ): Promise<{ synced: string[]; fresh: string[] }> {
    const g = await index(files);
    const dir = g.cg.getProjectRoot();
    edit(dir);
    await g.cg.sync();
    const synced = [...g.edges('calls'), ...g.edges('instantiates'), ...g.edges('references')];
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'gdscript-resolution-'));
    dirs.push(copy);
    copyDir(dir, copy);
    fs.rmSync(path.join(copy, '.codegraph'), { recursive: true, force: true });
    const fresh = await index({}, copy);
    return { synced, fresh: [...fresh.edges('calls'), ...fresh.edges('instantiates'), ...fresh.edges('references')] };
  }

  const base = {
    'project.godot': lines('config_version=5', '[autoload]', 'Svc="*res://svc_a.gd"'),
    'svc_a.gd': lines('extends Node', 'func serve() -> void:', '\tpass'),
    'svc_b.gd': lines('extends Node', 'func serve() -> void:', '\tpass'),
    'wall.gd': lines('class_name Wall', 'func hit() -> void:', '\tpass'),
    'door.gd': lines('class_name Door', 'func hit() -> void:', '\tpass'),
    'factory.gd': lines('class_name Factory', 'static func make() -> Wall:', '\treturn null'),
    'user.gd': lines(
      'extends Node',
      'func run() -> void:',
      '\tvar m := Factory.make()',
      '\tm.hit()',
      '\tSvc.serve()',
      '\tCrate.new()',
    ),
  };

  it('follows a changed return type in another file', async () => {
    const r = await syncedVsFresh(base, (dir) =>
      fs.writeFileSync(path.join(dir, 'factory.gd'), lines('class_name Factory', 'static func make() -> Door:', '\treturn null')));
    expect(r.synced).toContain('user::run -> Door::hit');
    expect(r.synced).toEqual(r.fresh);
  });

  it('follows a repointed autoload', async () => {
    const r = await syncedVsFresh(base, (dir) =>
      fs.writeFileSync(path.join(dir, 'project.godot'), lines('config_version=5', '[autoload]', 'Svc="*res://svc_b.gd"')));
    expect(r.synced).toContain('user::run -> svc_b::serve');
    expect(r.synced).toEqual(r.fresh);
  });

  it('links a .new() of a class added later', async () => {
    const r = await syncedVsFresh(base, (dir) =>
      fs.writeFileSync(path.join(dir, 'crate.gd'), lines('class_name Crate', 'func _init() -> void:', '\tpass')));
    expect(r.synced).toContain('user::run -> Crate');
    expect(r.synced).toEqual(r.fresh);
  });

  it('follows a scene connection when the script on its `to` node changes', async () => {
    const scene = (script: string) => lines(
      '[gd_scene format=3]',
      `[ext_resource type="Script" path="res://${script}" id="1"]`,
      '[node name="Root" type="Control"]',
      'script = ExtResource("1")',
      '[node name="Ok" type="Button" parent="."]',
      '[connection signal="pressed" from="Ok" to="." method="serve"]',
    );
    const files = { ...base, 'main.tscn': scene('svc_a.gd') };
    const swapped = await syncedVsFresh(files, (dir) => fs.writeFileSync(path.join(dir, 'main.tscn'), scene('svc_b.gd')));
    expect(swapped.synced).toContain('main.tscn::node:Root/Ok -> svc_b::serve');
    expect(swapped.synced).toEqual(swapped.fresh);
    // The scene itself is untouched: only what its script extends moves.
    const moved = await syncedVsFresh(files, (dir) => {
      fs.writeFileSync(path.join(dir, 'svc_a.gd'), lines('extends "res://svc_b.gd"'));
    });
    expect(moved.synced).toContain('main.tscn::node:Root/Ok -> svc_b::serve');
    expect(moved.synced).toEqual(moved.fresh);
  });

  it('drops edges onto a renamed class_name', async () => {
    const r = await syncedVsFresh(base, (dir) =>
      fs.writeFileSync(path.join(dir, 'wall.gd'), lines('class_name Barrier', 'func hit() -> void:', '\tpass')));
    expect(r.synced.filter((e) => e.includes('hit'))).toEqual([]);
    expect(r.synced).toEqual(r.fresh);
  });
});

describe('gdscript resolution: chaos regressions', () => {
  it('a signal on an engine-typed receiver, Object, Node and RefCounted among them, is not found by its name', async () => {
    const g = await index({
      'health.gd': lines('class_name Health', 'extends Node', 'signal changed', 'signal visibility_changed', 'func damage() -> void:', '\tchanged.emit()'),
      'user.gd': lines(
        'extends Node',
        'var r: Resource',
        'var ctl: Control',
        'var n: Node',
        'var rc: RefCounted',
        'var unt',
        'func wire() -> void:',
        '\tr.changed.connect(_h)',
        '\tctl.visibility_changed.connect(_h)',
        '\tunt.changed.connect(_h)',
        '\trc.changed.connect(_h)',
        '\tn.changed.connect(_h)',
        'func _h() -> void:',
        '\tpass',
      ),
    });
    // A receiver is followed only by the type it declares: `n: Node` says
    // nothing of Health, so its connect on line 12 is not linked by the name.
    const refs = (g.cg as any).db.db
      .prepare(`SELECT e.line FROM edges e JOIN nodes t ON t.id = e.target WHERE e.kind = 'references' AND t.name = 'changed'`)
      .all()
      .map((r: any) => r.line)
      .sort((a: number, b: number) => a - b);
    expect(refs).toEqual([6]);
    expect(g.callers('Health::visibility_changed')).toEqual([]);
  });

  it('super() calls the base version of the method it is written in', async () => {
    const g = await index({
      'base.gd': lines('class_name Base', 'func _init() -> void:', '\tpass', 'func attack(n: int) -> int:', '\treturn n'),
      'child.gd': lines(
        'class_name Child',
        'extends Base',
        'func _init() -> void:',
        '\tsuper()',
        'func attack(n: int) -> int:',
        '\treturn super(n) + 1',
      ),
    });
    expect(g.edges('calls')).toEqual(['Child::_init -> Base::_init', 'Child::attack -> Base::attack']);
  });

  it('an untyped variable reassigned to another type is a Variant', async () => {
    const g = await index({
      'idle.gd': lines('class_name IdleState', 'func update(dt: float) -> void:', '\tpass'),
      'run.gd': lines('class_name RunState', 'func update(dt: float) -> void:', '\tpass'),
      'machine.gd': lines(
        'extends Node',
        'var state = IdleState.new()',
        'var steady = IdleState.new()',
        'func change() -> void:',
        '\tstate = RunState.new()',
        '\tsteady = IdleState.new()',
        'func _process(dt: float) -> void:',
        '\tstate.update(dt)',
        '\tsteady.update(dt)',
        '\tvar x = IdleState.new()',
        '\tx = RunState.new()',
        '\tx.update(dt)',
        'func param(p = IdleState.new()) -> void:',
        '\tp = RunState.new()',
        '\tp.update(0.0)',
      ),
    });
    expect(g.edges('calls')).toEqual(['machine::_process -> IdleState::update']);
  });

  it('`:=` fixes the type: a later assignment does not make it a Variant', async () => {
    const g = await index({
      'idle.gd': lines('class_name IdleState', 'func update(dt: float) -> void:', '\tpass'),
      'machine.gd': lines(
        'extends Node',
        'var state := IdleState.new()',
        'func restore(old: Dictionary) -> void:',
        '\tstate = old["state"]',
        'func member() -> void:',
        '\tstate.update(0.0)',
        'func local(old: Dictionary) -> void:',
        '\tvar x := IdleState.new()',
        '\tx = old["state"]',
        '\tx.update(0.0)',
        'func param(old: Dictionary, p := IdleState.new()) -> void:',
        '\tp = old["state"]',
        '\tp.update(0.0)',
      ),
    });
    expect(g.edges('calls')).toEqual([
      'machine::local -> IdleState::update',
      'machine::member -> IdleState::update',
      'machine::param -> IdleState::update',
    ]);
  });

  it('call_deferred and call on a method run it; with a name they run that method of the object', async () => {
    const g = await index({
      'pen.gd': lines('class_name Pen', 'func clean() -> void:', '\tpass'),
      'user.gd': lines(
        'extends Node',
        'var pen: Pen',
        'func run() -> void:',
        '\t_go.call_deferred()',
        'func direct() -> void:',
        '\t_go.call(1)',
        'func other() -> void:',
        '\tpen.clean.call_deferred()',
        'func shadowed(_go: Callable) -> void:',
        '\t_go.call_deferred()',
        'func named() -> void:',
        '\tself.call_deferred("_go")',
        'func named_bare() -> void:',
        '\tcall_deferred(&"_go", amount())',
        'func amount() -> int:',
        '\treturn 1',
        'func named_other() -> void:',
        '\tpen.call("clean")',
        '\tpen.call("missing")',
        'func with_text() -> void:',
        '\t_go.call("clean")',
        'func _go() -> void:',
        '\tpass',
      ),
    });
    expect(g.edges('calls')).toEqual([
      'user::direct -> user::_go',
      'user::named -> user::_go',
      'user::named_bare -> user::_go',
      'user::named_bare -> user::amount',
      'user::named_other -> Pen::clean',
      'user::other -> Pen::clean',
      'user::run -> user::_go',
      'user::with_text -> user::_go',
    ]);
  });

  it('an emit reaches what a lambda handler calls, not what is around it or registered in it', async () => {
    const g = await index({
      'card.gd': lines(
        'class_name Card', 'extends Node', 'signal dropped(id: String)', 'signal lost',
        'func let_go() -> void:', '\tdropped.emit("x")',
        'func lose() -> void:', '\tlost.emit()',
      ),
      'screen.gd': lines(
        'extends Node',
        'func build(c: Card) -> void:',
        '\tbefore()',
        '\tc.dropped.connect(func(id: String) -> void:',
        '\t\tprint("a ) in a string", id) # and ) in a comment',
        '\t\tif id:',
        '\t\t\tsow(id)',
        '\t\tc.lost.connect(func() -> void: close())',
        '\t\tdone())',
        '\tc.lost.connect(func() -> void: shut()); after()',
        'func before() -> void:', '\tpass',
        'func after() -> void:', '\tpass',
        'func sow(_id: String) -> void:', '\tpass',
        'func done() -> void:', '\tpass',
        'func close() -> void:', '\tpass',
        'func shut() -> void:', '\tpass',
      ),
    });
    const from = (name: string) => g.edges('calls').filter((e) => e.startsWith(`Card::${name} `));
    expect(from('let_go')).toEqual(['Card::let_go -> screen::done', 'Card::let_go -> screen::sow']);
    expect(from('lose')).toEqual(['Card::lose -> screen::close', 'Card::lose -> screen::shut']);
  });

  it('reads `&"x"` as the string it names', async () => {
    const g = await index({
      'user.gd': lines(
        'extends Node',
        'signal done',
        'func wire() -> void:',
        '\tconnect(&"done", Callable(self, &"_on_done"))',
        'func fire() -> void:',
        '\temit_signal(&"done")',
        'func fire_self() -> void:',
        '\tself.emit_signal(&"done")',
        'func _on_done() -> void:',
        '\tpass',
      ),
    });
    expect(g.edges('calls')).toEqual(['user::fire -> user::_on_done', 'user::fire_self -> user::_on_done']);
  });

  it('a local enum shadows a global class; an inner class cannot call the outer instance', async () => {
    const g = await index({
      'door.gd': lines('class_name Door', 'func open() -> void:', '\tpass'),
      'host.gd': lines(
        'class_name Host',
        'enum Door { OPEN, CLOSED }',
        'var member: Door',
        'func reset() -> void:',
        '\tpass',
        'static func make() -> void:',
        '\tpass',
        'func run() -> void:',
        '\tmember.open()',
        'class Inner:',
        '\tfunc f() -> void:',
        '\t\treset()',
        '\t\tmake()',
      ),
    });
    // Godot 4.7 rejects a bare call of the outer class's static function as well:
    // `Function "make()" not found in base self.` An inner class sees only its
    // outer classes' constants and enums.
    expect(g.edges('calls')).toEqual([]);
  });

  it('extends a class inside a script by path; unicode names; only * autoloads', async () => {
    const g = await index({
      'project.godot': lines('config_version=5', '[autoload]', 'Raw="res://raw.gd"', 'Star="*res://raw.gd"'),
      'raw.gd': lines('extends Node', 'func ping() -> void:', '\tpass'),
      'outer.gd': lines('class_name Outer', 'class Inner:', '\tfunc both() -> void:', '\t\tpass', 'func both() -> void:', '\tpass'),
      'ext.gd': lines('extends "res://outer.gd".Inner', 'func run() -> void:', '\tboth()'),
      'café.gd': lines('class_name Café', 'func ñame() -> void:', '\tpass'),
      'user.gd': lines(
        'extends Node',
        'func run() -> void:',
        '\tvar vär: Café = Café.new()',
        '\tvär.ñame()',
        '\tRaw.ping()',
        '\tStar.ping()',
      ),
    });
    expect(g.edges('extends')).toEqual(['ext -> Outer::Inner']);
    expect(g.edges('calls')).toEqual([
      'ext::run -> Outer::Inner::both',
      'user::run -> Café::ñame',
      'user::run -> raw::ping',
    ]);
  });

  it('only the emit call itself makes a function an emitter', async () => {
    const g = await index({
      'user.gd': lines(
        'extends Node',
        'signal c',
        'signal unrelated',
        'func not_emitter() -> void:',
        '\tc.connect(_on_c); emit_signal("unrelated")',
        'func emitter() -> void:',
        '\tc.emit()',
        'func _on_c() -> void:',
        '\tpass',
      ),
    });
    expect(g.callers('user::_on_c')).toEqual(['user::emitter', 'user::not_emitter']);
    const synth = g.cg.getCallers(g.node('user::_on_c').id).filter((c) => c.edge.provenance === 'heuristic');
    expect(synth.map((c) => c.node.name)).toEqual(['emitter']);
  });
});

describe('scene connections', () => {
  const scene = (...body: string[]) => lines('[gd_scene format=3]', ...body);
  const press = (to: string, method = '_on_press') => `[connection signal="pressed" from="Ok" to="${to}" method="${method}"]`;
  const script = lines('extends Control', 'func _on_press() -> void:', '\tpass');

  it('reach the script on the `to` node, not a namesake, and nothing without a script', async () => {
    const g = await index({
      'project.godot': 'config_version=5\n',
      'a.gd': script,
      'b.gd': script,
      'b.tscn': scene(
        '[ext_resource type="Script" path="res://b.gd" id="1_b"]',
        '[node name="Root" type="Control"]',
        'script = ExtResource("1_b")',
        '[node name="Ok" type="Button" parent="." groups=["ui", "big"]]',
        press('.'),
      ),
      'bare.tscn': scene('[node name="Root" type="Control"]', '[node name="Ok" type="Button" parent="."]', press('.')),
      'lacks.tscn': scene(
        '[ext_resource type="Script" path="res://b.gd" id="1_b"]',
        '[node name="Root" type="Control"]',
        'script = ExtResource("1_b")',
        '[node name="Ok" type="Button" parent="."]',
        press('.', '_missing'),
      ),
    });
    expect(g.edges('calls')).toEqual(['b.tscn::node:Root/Ok -> b::_on_press']);
  });

  it('reach an inherited method, the root script of an instanced scene, and a Godot 3 scene', async () => {
    const g = await index({
      'project.godot': 'config_version=5\n',
      'base.gd': script,
      'panel.gd': lines('extends "res://base.gd"'),
      'panel.tscn': scene(
        '[ext_resource path="res://panel.gd" type="Script" id=1]',
        '[node name="Panel" type="Control"]',
        'script = ExtResource( 1 )',
        '[node name="Ok" type="Button" parent="."]',
        press('.'),
      ),
      // Instances panel.tscn as its own root, with no script of its own.
      'fancy.tscn': scene('[ext_resource type="PackedScene" path="res://panel.tscn" id="1"]', '[node name="Fancy" instance=ExtResource("1")]'),
      'main.tscn': scene(
        '[ext_resource type="PackedScene" path="res://fancy.tscn" id="1"]',
        '[node name="Main" type="Control"]',
        '[node name="Ok" type="Button" parent="."]',
        '[node name="Inst" parent="." groups=["ui"] instance=ExtResource("1")]',
        press('Inst'),
      ),
    });
    expect(g.edges('calls')).toEqual([
      'main.tscn::node:Main/Ok -> base::_on_press',
      'panel.tscn::node:Panel/Ok -> base::_on_press',
    ]);
  });
});
