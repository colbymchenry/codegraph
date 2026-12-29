/**
 * What GDScript and Godot resolution may and may not touch: a slash means a
 * scene path only in Godot's own languages, and a script's scope answers only
 * the reference kinds it knows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { matchByFilePath, matchByQualifiedName } from '../src/resolution/name-matcher';
import { matchGodotReference } from '../src/resolution/gdscript';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import type { Language, ReferenceKind } from '../src/types';

let cg: CodeGraph | undefined;
let dir: string | undefined;
afterEach(() => {
  cg?.destroy(); cg = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function index(files: Record<string, string>): Promise<CodeGraph> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-gdscript-resolution-'));
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), `${source}\n`);
  }
  cg = CodeGraph.initSync(dir, { silent: true });
  await cg.indexAll();
  return cg;
}

function ref(referenceName: string, language: string, referenceKind: ReferenceKind = 'calls'): UnresolvedRef {
  return { fromNodeId: 'caller', referenceName, referenceKind, line: 1, column: 0, filePath: 'a.x', language: language as Language };
}

/** A context with nothing in it that records the names asked of it. */
function recordingContext(): { ctx: ResolutionContext; getNodesByName: ReturnType<typeof vi.fn> } {
  const getNodesByName = vi.fn(() => []);
  const ctx = new Proxy({ getNodesByName } as unknown as ResolutionContext, {
    get: (target, prop) => (target as never)[prop] ?? (() => []),
  });
  return { ctx, getNodesByName };
}

describe('a slash outside Godot', () => {
  it.each(['erlang', 'elixir', 'typescript'])('leaves %s `f/1` unqualified', (language) => {
    const { ctx, getNodesByName } = recordingContext();
    expect(matchByQualifiedName(ref('f/1', language), ctx)).toBeNull();
    expect(getNodesByName).not.toHaveBeenCalled();
  });

  it.each(['erlang', 'elixir'])('keeps %s `mod::f/2` whole in its last segment', (language) => {
    const { ctx, getNodesByName } = recordingContext();
    matchByQualifiedName(ref('mod::f/2', language), ctx);
    expect(getNodesByName).not.toHaveBeenCalledWith('2');
  });

  it('does not read res:// as a project path in another language', () => {
    const file = { kind: 'file', qualifiedName: 'x/a.gd', filePath: 'x/a.gd', id: 'file:x/a.gd' };
    const ctx = new Proxy({ getNodesByName: () => [file] } as unknown as ResolutionContext, {
      get: (target, prop) => (target as never)[prop] ?? (() => []),
    });
    const written = ref('res://x/a.gd', 'typescript', 'references');
    // main's answer: no exact or suffix match, only the one file of that name.
    expect(matchByFilePath(written, ctx)?.confidence).toBe(0.7);
    expect(matchGodotReference(written, ctx)).toBeUndefined();
  });

  it('resolves Erlang local and remote calls end to end', async () => {
    const graph = await index({
      'lib.erl': '-module(lib).\n-export([f/1]).\nf(X) -> X.',
      'main.erl': '-module(main).\n-export([g/0]).\ng() -> h(1), lib:f(2).\nh(X) -> X.',
    });
    const g = graph.getNodesInFile('main.erl').find((n) => n.name === 'g')!;
    const callees = graph.getCallees(g.id).filter((c) => c.edge.kind === 'calls').map((c) => `${c.node.filePath}:${c.node.name}`).sort();
    expect(callees).toEqual(['lib.erl:f', 'main.erl:h']);
  });
});

describe('reference kinds in a script', () => {
  it('leaves a kind the script scope does not know to the shared strategies', () => {
    const { ctx } = recordingContext();
    for (const kind of ['implements', 'overrides', 'returns', 'type_of', 'exports', 'contains'] as const) {
      expect(matchGodotReference(ref('Foo', 'gdscript', kind), ctx)).toBeUndefined();
    }
  });

  it('does not take an annotation for a method of its name', async () => {
    const graph = await index({
      'base.gd': '@abstract\nclass_name Base\nextends Node\nfunc abstract():\n\tpass',
    });
    const abstract = graph.getNodesInFile('base.gd').find((n) => n.name === 'abstract')!;
    expect(graph.getCallers(abstract.id)).toEqual([]);
    const db = (graph as any).db.db;
    expect(db.prepare(`SELECT COUNT(*) n FROM edges WHERE kind = 'decorates'`).get().n).toBe(0);
  });
});

describe('scene node references', () => {
  const scene = (root: string, script: string) => [
    '[gd_scene format=3]',
    `[ext_resource type="Script" path="res://${script}" id="1"]`,
    `[node name="${root}" type="Control"]`,
    'script = ExtResource("1")',
    `[node name="Panel" type="Panel" parent="."]`,
    '[node name="Label" type="Label" parent="Panel"]',
  ].join('\n');
  const labelFile = (graph: CodeGraph, script: string) => {
    const run = graph.getNodesInFile(script).find((n) => n.name === 'run')!;
    return (graph as any).db.db.prepare(
      `SELECT t.file_path f FROM edges e JOIN nodes t ON t.id = e.target
       WHERE e.source = ? AND e.kind = 'references' AND t.name = 'Label' ORDER BY f`
    ).all(run.id).map((r: any) => r.f);
  };

  it('goes to the scene its script is attached to, not a namesake in another', async () => {
    const graph = await index({
      'project.godot': '[application]',
      'a.tscn': scene('A', 'a.gd'),
      'b.tscn': scene('B', 'b.gd'),
      'a.gd': 'extends Control\nfunc run():\n\tvar l = $Panel/Label',
      'b.gd': 'extends Control\nfunc run():\n\tvar l = get_node("Panel/Label")',
    });
    expect(labelFile(graph, 'a.gd')).toEqual(['a.tscn']);
    expect(labelFile(graph, 'b.gd')).toEqual(['b.tscn']);
  });

  it('reaches every scene the script is attached to', async () => {
    const graph = await index({
      'project.godot': '[application]',
      'a.tscn': scene('A', 'shared.gd'),
      'b.tscn': scene('B', 'shared.gd'),
      'shared.gd': 'extends Control\nfunc run():\n\tvar l = %Label',
    });
    expect(labelFile(graph, 'shared.gd')).toEqual(['a.tscn', 'b.tscn']);
  });

  it('takes a scene the script is not attached to only when no other has the node', async () => {
    const graph = await index({
      'project.godot': '[application]',
      'a.tscn': scene('A', 'other.gd'),
      'b.tscn': scene('B', 'other.gd'),
      'only.tscn': '[gd_scene format=3]\n[node name="Solo" type="Control"]',
      'other.gd': 'extends Control',
      'free.gd': 'extends Node\nfunc run():\n\tvar l = get_node("Panel/Label")\n\tvar s = get_node("Solo")',
    });
    expect(labelFile(graph, 'free.gd')).toEqual([]);
    const run = graph.getNodesInFile('free.gd').find((n) => n.name === 'run')!;
    const solo = (graph as any).db.db.prepare(
      `SELECT COUNT(*) n FROM edges e JOIN nodes t ON t.id = e.target WHERE e.source = ? AND t.name = 'Solo'`
    ).get(run.id).n;
    expect(solo).toBe(1);
  });
});

describe('signal dispatch', () => {
  const synthesized = (graph: CodeGraph) => (graph as any).db.db.prepare(
    `SELECT s.name src, t.name tgt, json_extract(e.metadata, '$.event') event, json_extract(e.metadata, '$.registeredAt') site
     FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
     WHERE json_extract(e.metadata, '$.synthesizedBy') = 'gdscript-signal' ORDER BY tgt`
  ).all();
  const withHandlers = (count: number) => {
    const handlers = Array.from({ length: count }, (_, i) => `h${i}`);
    return [
      'extends Node',
      'signal fired',
      'func fire():',
      '\tfired.emit()',
      'func wire():',
      ...handlers.map((h) => `\tfired.connect(${h})`),
      ...handlers.flatMap((h) => [`func ${h}():`, '\tpass']),
    ].join('\n');
  };

  it('bridges up to six handlers of a signal and none of a signal with seven', async () => {
    const six = await index({ 'six.gd': withHandlers(6) });
    expect(synthesized(six)).toHaveLength(6);
    six.destroy(); cg = undefined;
    fs.rmSync(dir!, { recursive: true, force: true });
    const seven = await index({ 'seven.gd': withHandlers(7) });
    expect(synthesized(seven)).toEqual([]);
  });

  it('says where a handler was registered, in another file', async () => {
    const graph = await index({
      'bus.gd': 'class_name Bus\nextends Node\nsignal fired\nfunc fire():\n\tfired.emit()',
      'sub.gd': 'extends Node\nfunc wire(bus: Bus):\n\tbus.fired.connect(on_fired)\nfunc on_fired():\n\tpass',
    });
    expect(synthesized(graph)).toEqual([{ src: 'fire', tgt: 'on_fired', event: 'fired', site: 'sub.gd:3' }]);
  });

  it.each([
    ['bound', 'fired.connect(on_fired.bind(1))'],
    ['self', 'fired.connect(self.on_fired)'],
    ['self bound', 'fired.connect(self.on_fired.bind(1))'],
    ['Callable', 'fired.connect(Callable(self, "on_fired"))'],
    ['string form', 'connect("fired", on_fired)'],
    ['flags', 'fired.connect(on_fired, CONNECT_ONE_SHOT)'],
    ['Godot 3 string form', 'connect("fired", self, "on_fired")'],
  ])('finds the handler of a %s connect', async (_name, connect) => {
    const graph = await index({
      'a.gd': `extends Node\nsignal fired\nfunc fire():\n\tfired.emit()\nfunc wire():\n\t${connect}\nfunc on_fired():\n\tpass`,
    });
    expect(synthesized(graph).map((e: any) => e.tgt)).toEqual(['on_fired']);
  });

  it('does not take the object of a Godot 3 connect for a signal', async () => {
    const graph = await index({
      'a.gd': [
        'extends Node',
        'signal button',
        'var sig_var',
        'func fire():',
        '\tbutton.emit()',
        'func wire(button: Object):',
        '\tbutton.connect(sig_var, self, "m")',
        'func wire_field():',
        '\tself.button.connect(sig_var, self, "m")',
        'func m():',
        '\tpass',
      ].join('\n'),
    });
    const db = (graph as any).db.db;
    const signalRefs = db.prepare(
      `SELECT s.name src FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE e.kind = 'references' AND t.name = 'button' ORDER BY src`
    ).all().map((r: any) => r.src);
    expect(signalRefs).toEqual(['fire']);
    expect(synthesized(graph)).toEqual([]);
    // The registration itself is still known.
    const registrations = db.prepare(
      `SELECT s.name src FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE e.kind = 'references' AND t.name = 'm' ORDER BY src`
    ).all().map((r: any) => r.src);
    expect(registrations).toEqual(['wire', 'wire_field']);
  });

  it('picks up a connect added to a file with no class or extends in it', async () => {
    const graph = await index({
      'bus.gd': 'class_name Bus\nextends Node\nsignal fired\nfunc fire():\n\tfired.emit()',
      'sub.gd': 'func wire(bus: Bus):\n\tpass\nfunc on_fired():\n\tpass',
    });
    expect(synthesized(graph)).toEqual([]);
    fs.writeFileSync(path.join(dir!, 'sub.gd'), 'func wire(bus: Bus):\n\tbus.fired.connect(on_fired)\nfunc on_fired():\n\tpass\n');
    await graph.sync({ paths: ['sub.gd'] });
    expect(synthesized(graph).map((e: any) => e.tgt)).toEqual(['on_fired']);
  });
});

describe('autoloads', () => {
  const calleeFiles = (graph: CodeGraph, script = 'caller.gd') => {
    const run = graph.getNodesInFile(script).find((n) => n.name === 'run')!;
    return graph.getCallees(run.id).filter((c) => c.edge.kind === 'calls').map((c) => c.node.filePath);
  };
  const caller = 'extends Node\nfunc run():\n\tService.save()';
  const service = 'extends Node\nfunc save():\n\tpass';

  it('reaches the script on the root of an autoload scene', async () => {
    const graph = await index({
      'project.godot': '[autoload]\nService="*res://service.tscn"',
      'service.tscn': [
        '[gd_scene format=3]',
        '[ext_resource type="Script" path="res://child.gd" id="2"]',
        '[ext_resource type="Script" path="res://root.gd" id="1"]',
        '[node name="Root" type="Node"]',
        'script = ExtResource("1")',
        '[node name="Child" type="Node" parent="."]',
        'script = ExtResource("2")',
      ].join('\n'),
      'root.gd': service,
      'child.gd': service,
      'caller.gd': caller,
    });
    expect(calleeFiles(graph)).toEqual(['root.gd']);
  });

  it('finds nothing for a scene whose root has no script, not the script of a child', async () => {
    const graph = await index({
      'project.godot': '[autoload]\nService="*res://service.tscn"',
      'service.tscn': [
        '[gd_scene format=3]',
        '[ext_resource type="Script" path="res://child.gd" id="2"]',
        '[node name="Root" type="Node"]',
        '[node name="Child" type="Node" parent="."]',
        'script = ExtResource("2")',
      ].join('\n'),
      'child.gd': service,
      'caller.gd': caller,
    });
    expect(calleeFiles(graph)).toEqual([]);
  });

  it('rebinds without parsing a script again, and leaves them alone for any other edit', async () => {
    const graph = await index({
      'project.godot': '[application]\nconfig/name="x"\n[autoload]\nService="*res://first.gd"',
      'first.gd': service,
      'second.gd': service,
      'caller.gd': caller,
    });
    const indexed = () => (graph as any).db.db.prepare(`SELECT indexed_at i FROM files WHERE path = 'caller.gd'`).get().i;
    const edgeId = () => (graph as any).db.db.prepare(
      `SELECT e.rowid r FROM edges e JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND t.name = 'save'`
    ).get().r;
    const before = { indexed: indexed(), edge: edgeId() };

    fs.writeFileSync(path.join(dir!, 'project.godot'), '[application]\nconfig/name="y"\n[autoload]\nService="*res://first.gd"\n');
    await graph.sync({ paths: ['project.godot'] });
    expect(calleeFiles(graph)).toEqual(['first.gd']);
    expect(edgeId()).toBe(before.edge);

    fs.writeFileSync(path.join(dir!, 'project.godot'), '[application]\nconfig/name="y"\n[autoload]\nService="*res://second.gd"\n');
    await graph.sync({ paths: ['project.godot'] });
    expect(calleeFiles(graph)).toEqual(['second.gd']);
    expect(indexed()).toBe(before.indexed);
  });

  it('rebinds a project.godot in a subfolder, and binds a name added later', async () => {
    const graph = await index({
      'game/project.godot': '[application]\nconfig/name="x"',
      'game/service.gd': service,
      'game/caller.gd': caller,
    });
    expect(calleeFiles(graph, 'game/caller.gd')).toEqual([]);
    fs.writeFileSync(path.join(dir!, 'game/project.godot'), '[autoload]\nService="*res://service.gd"\n');
    await graph.sync({ paths: ['game/project.godot'] });
    expect(calleeFiles(graph, 'game/caller.gd')).toEqual(['game/service.gd']);
  });
});

describe('receivers', () => {
  const callees = (graph: CodeGraph, script: string, fn = 'run') => {
    const node = graph.getNodesInFile(script).find((n) => n.name === fn)!;
    return graph.getCallees(node.id).filter((c) => c.edge.kind === 'calls').map((c) => `${c.node.filePath}:${c.node.name}`);
  };
  const exported = 'class_name Service\nextends Node\nfunc save():\n\tpass\nstatic func make():\n\tpass';

  it('reads an undeclared identifier as the exported class of that name', async () => {
    const graph = await index({ 'service.gd': exported, 'a.gd': 'extends Node\nfunc run():\n\tService.make()' });
    expect(callees(graph, 'a.gd')).toEqual(['service.gd:make']);
  });

  it('reads nothing into a declared local without a type, even with the name of a class', async () => {
    const graph = await index({
      'service.gd': exported,
      'a.gd': 'extends Node\nfunc run():\n\tvar Service = get_child(0)\n\tService.save()',
    });
    expect(callees(graph, 'a.gd')).toEqual([]);
  });

  it('reads nothing into a parameter without a type, even with the name of a class', async () => {
    const graph = await index({
      'service.gd': exported,
      'a.gd': 'extends Node\nfunc run(Service):\n\tService.save()',
    });
    expect(callees(graph, 'a.gd')).toEqual([]);
  });

  it('reads a local declared after the call as not yet in view', async () => {
    const graph = await index({
      'service.gd': exported,
      'a.gd': 'extends Node\nfunc run():\n\tService.make()\n\tvar Service = get_child(0)',
    });
    expect(callees(graph, 'a.gd')).toEqual(['service.gd:make']);
  });
});

describe('inner classes and the script around them', () => {
  const callees = (graph: CodeGraph, script: string) => {
    const node = graph.getNodesInFile(script).find((n) => n.name === 'run')!;
    return graph.getCallees(node.id).map((c) => `${c.edge.kind}:${c.node.filePath}:${c.node.name}`).sort();
  };
  const helper = 'extends Node\nstatic func help():\n\tpass';

  it('sees an outer script constant holding a preload', async () => {
    const graph = await index({
      'helper.gd': helper,
      'a.gd': 'extends Node\nconst Helper = preload("helper.gd")\nclass Inner:\n\tfunc run():\n\t\tHelper.help()',
    });
    expect(callees(graph, 'a.gd')).toEqual(['calls:helper.gd:help']);
  });

  it('sees it from two classes in', async () => {
    const graph = await index({
      'helper.gd': helper,
      'a.gd': 'extends Node\nconst Helper = preload("helper.gd")\nclass Mid:\n\tclass Inner:\n\t\tfunc run():\n\t\t\tHelper.help()',
    });
    expect(callees(graph, 'a.gd')).toEqual(['calls:helper.gd:help']);
  });

  it('does not see an outer script field', async () => {
    const graph = await index({
      'helper.gd': 'class_name Helper\nextends Node\nfunc help():\n\tpass',
      'a.gd': 'extends Node\nvar helper: Helper\nclass Inner:\n\tfunc run():\n\t\thelper.help()',
    });
    expect(callees(graph, 'a.gd')).toEqual([]);
  });

  it('prefers its own constant to the one outside', async () => {
    const graph = await index({
      'one.gd': helper,
      'two.gd': helper,
      'a.gd': 'extends Node\nconst Helper = preload("one.gd")\nclass Inner:\n\tconst Helper = preload("two.gd")\n\tfunc run():\n\t\tHelper.help()',
    });
    expect(callees(graph, 'a.gd')).toEqual(['calls:two.gd:help']);
  });

  it('reaches a sibling inner class of the script', async () => {
    const graph = await index({
      'a.gd': 'extends Node\nclass Sibling:\n\tstatic func help():\n\t\tpass\nclass Inner:\n\tfunc run():\n\t\tSibling.help()',
    });
    expect(callees(graph, 'a.gd')).toEqual(['calls:a.gd:help']);
  });

  it('follows a preload bound over two lines or with a comment', async () => {
    const graph = await index({
      'helper.gd': helper,
      'a.gd': 'extends Node\nconst Helper = preload(\n\t"helper.gd"\n) # the helper\nfunc run():\n\tHelper.help()',
    });
    expect(callees(graph, 'a.gd')).toEqual(['calls:helper.gd:help']);
  });
});

describe('receivers a call infers, casts or reaches through a field', () => {
  const callers = (graph: CodeGraph, file: string, method: string) => {
    const target = graph.getNodesInFile(file).find((n) => n.name === method && n.kind === 'method')!;
    return graph.getCallers(target.id).filter((c) => c.edge.kind === 'calls').map((c) => c.node.name).sort();
  };
  const battle = 'class_name Battle\nextends RefCounted\nfunc plan() -> int:\n\treturn 1';
  const play = 'class_name Play\nextends RefCounted\nvar battle: Battle';

  it('reaches the method from all eight forms', async () => {
    const graph = await index({
      'battle.gd': battle,
      'play.gd': play,
      'caller.gd': [
        'extends Node',
        'var play: Play',
        'func _make() -> Battle:',
        '\treturn Battle.new()',
        'func direct_new() -> void:',
        '\tvar b := Battle.new()',
        '\tb.plan()',
        'func explicit_type() -> void:',
        '\tvar b: Battle = _make()',
        '\tb.plan()',
        'func typed_loop(all: Array[Battle]) -> void:',
        '\tfor b in all:',
        '\t\tb.plan()',
        'func inferred_return() -> void:',
        '\tvar b := _make()',
        '\tb.plan()',
        'func chained_member() -> void:',
        '\tplay.battle.plan()',
        'func chained_param(p: Play) -> void:',
        '\tp.battle.plan()',
        'func chained_call() -> void:',
        '\t_make().plan()',
        'func cast_local(o: Object) -> void:',
        '\tvar b := o as Battle',
        '\tb.plan()',
      ].join('\n'),
    });
    expect(callers(graph, 'battle.gd', 'plan')).toEqual([
      'cast_local', 'chained_call', 'chained_member', 'chained_param', 'direct_new', 'explicit_type', 'inferred_return', 'typed_loop',
    ]);
  });

  it('takes an instance of the class new() is called on, an inner class included', async () => {
    const graph = await index({
      'battle.gd': battle,
      'outer.gd': 'class_name Outer\nextends RefCounted\nclass Inner:\n\tfunc plan() -> int:\n\t\treturn 2',
      'caller.gd': [
        'extends Node',
        'func new_chained() -> void:',
        '\tBattle.new().plan()',
        'func inner_local() -> void:',
        '\tvar i := Outer.Inner.new()',
        '\ti.plan()',
        'func inner_assigned() -> void:',
        '\tvar i = Outer.Inner.new()',
        '\ti.plan()',
        'func inner_chained() -> void:',
        '\tOuter.Inner.new().plan()',
      ].join('\n'),
    });
    expect(callers(graph, 'battle.gd', 'plan')).toEqual(['new_chained']);
    expect(callers(graph, 'outer.gd', 'plan')).toEqual(['inner_assigned', 'inner_chained', 'inner_local']);
  });

  it('reaches it through self, a cast in parentheses, a typed receiver\'s call and a local chained from a local', async () => {
    const graph = await index({
      'battle.gd': battle,
      'play.gd': `${play}\nfunc current() -> Battle:\n\treturn battle`,
      'caller.gd': [
        'extends Node',
        'func _make() -> Battle:',
        '\treturn Battle.new()',
        'func on_self() -> void:',
        '\tself._make().plan()',
        'func in_parentheses(o: Object) -> void:',
        '\t(o as Battle).plan()',
        'func typed_call(p: Play) -> void:',
        '\tvar b := p.current()',
        '\tb.plan()',
        'func local_chain() -> void:',
        '\tvar p := Play.new()',
        '\tvar b := p.current()',
        '\tb.plan()',
        'func local_field() -> void:',
        '\tvar p := Play.new()',
        '\tp.battle.plan()',
      ].join('\n'),
    });
    expect(callers(graph, 'battle.gd', 'plan')).toEqual(['in_parentheses', 'local_chain', 'local_field', 'on_self', 'typed_call']);
  });

  it('reads no type from an untyped or Variant result, or an engine type', async () => {
    const graph = await index({
      'battle.gd': battle,
      'caller.gd': [
        'extends Node',
        'func _make() -> Battle:',
        '\treturn Battle.new()',
        'func _any():',
        '\treturn Battle.new()',
        'func _variant() -> Variant:',
        '\treturn Battle.new()',
        'func _node() -> Node:',
        '\treturn null',
        'func assigned() -> void:',
        '\tvar b = _make()',
        '\tb.plan()',
        'func untyped() -> void:',
        '\t_any().plan()',
        'func variant() -> void:',
        '\tvar b := _variant()',
        '\tb.plan()',
        'func engine() -> void:',
        '\t_node().plan()',
        'func unknown_method() -> void:',
        '\t_missing().plan()',
      ].join('\n'),
    });
    // `=` alone holds what `_make()` returns as long as nothing else is assigned.
    expect(callers(graph, 'battle.gd', 'plan')).toEqual(['assigned']);
  });

  it('keeps a namesake method of another class out, and reaches a base class method through `-> Base`', async () => {
    const graph = await index({
      'base.gd': 'class_name Base\nextends RefCounted\nfunc plan() -> int:\n\treturn 0',
      'battle.gd': 'class_name Battle\nextends Base\nfunc plan() -> int:\n\treturn 1',
      'other.gd': 'class_name Other\nextends RefCounted\nfunc plan() -> int:\n\treturn 2',
      'caller.gd': [
        'extends Node',
        'func _base() -> Base:',
        '\treturn Battle.new()',
        'func _battle() -> Battle:',
        '\treturn Battle.new()',
        'func through_base() -> void:',
        '\t_base().plan()',
        'func explicit_base() -> void:',
        '\tvar b: Base = _battle()',
        '\tb.plan()',
        'func through_battle() -> void:',
        '\tvar b := _battle()',
        '\tb.plan()',
      ].join('\n'),
    });
    expect(callers(graph, 'base.gd', 'plan')).toEqual(['explicit_base', 'through_base']);
    expect(callers(graph, 'battle.gd', 'plan')).toEqual(['through_battle']);
    expect(callers(graph, 'other.gd', 'plan')).toEqual([]);
  });
});

describe('what a bare call of a builtin is', () => {
  const unresolved = (graph: CodeGraph) => ((graph as any).db.db.prepare(
    `SELECT reference_name n FROM unresolved_refs ORDER BY 1`).all() as Array<{ n: string }>).map((r) => r.n);
  const callers = (graph: CodeGraph, file: string, method: string) => {
    const target = graph.getNodesInFile(file).find((n) => n.name === method && n.kind === 'method')!;
    return graph.getCallers(target.id).filter((c) => c.edge.kind === 'calls').map((c) => c.node.name).sort();
  };

  it('takes a constructor or a global function for no method of self', async () => {
    const graph = await index({
      'caller.gd': [
        'extends Node',
        'func run() -> void:',
        '\tVector2().normalized()',
        '\tPackedByteArray().resize(4)',
        '\tstr(1).strip_edges()',
        '\trange(3).size()',
        '\tvar v := Vector2i()',
        '\tv.abs()',
        '\t_make().go()',
      ].join('\n'),
    });
    const names = unresolved(graph);
    expect(names.filter((n) => n.startsWith('self.'))).toEqual(['self._make().go']);
  });

  // Godot 4 runs the builtin for a bare `range()` even where the class has a
  // `func range()`; the method is reached only through `self.`.
  it('keeps a project method named like a builtin to `self.range()`', async () => {
    const graph = await index({
      'battle.gd': 'class_name Battle\nextends RefCounted\nfunc plan() -> int:\n\treturn 1',
      'caller.gd': [
        'extends Node',
        'func range(n: int) -> Battle:',
        '\treturn Battle.new()',
        'func bare() -> void:',
        '\trange(3).plan()',
        'func on_self() -> void:',
        '\tself.range(3).plan()',
      ].join('\n'),
    });
    expect(callers(graph, 'battle.gd', 'plan')).toEqual(['on_self']);
  });
});

describe('a method held as a Callable', () => {
  const targets = (graph: CodeGraph, from: string, kind: 'calls' | 'references') => {
    const run = graph.getNodesInFile('caller.gd').find((n) => n.name === from)!;
    return graph.getOutgoingEdges(run.id).filter((e) => e.kind === kind)
      .map((e) => graph.getNode(e.target)!).map((n) => `${n.filePath}:${n.name}`).sort();
  };
  const service = [
    'class_name Service',
    'extends Node',
    'var redo: Callable',
    'var child: Service',
    'func undo(flag: bool) -> void:',
    '\tpass',
  ].join('\n');
  const other = 'class_name Other\nextends Node\nfunc undo(flag: bool) -> void:\n\tpass';

  it('refers to the method `bind` is called on, through any receiver', async () => {
    const graph = await index({
      'service.gd': service,
      'other.gd': other,
      'caller.gd': [
        'extends Node',
        'var service: Service',
        'func undo(flag: bool) -> void:',
        '\tpass',
        'func bare(u: UndoRedo) -> void:',
        '\tu.add_do_method(undo.bind(true))',
        'func on_self(u: UndoRedo) -> void:',
        '\tu.add_do_method(self.undo.bind(true))',
        'func on_field(u: UndoRedo) -> void:',
        '\tu.add_do_method(service.undo.bind(true))',
        'func on_chain(u: UndoRedo) -> void:',
        '\tu.add_do_method(service.child.undo.bind(true))',
        'func on_class(u: UndoRedo, s: Service) -> void:',
        '\tu.add_do_method(s.undo.bind(false))',
      ].join('\n'),
    });
    expect(targets(graph, 'bare', 'references')).toEqual(['caller.gd:undo']);
    expect(targets(graph, 'on_self', 'references')).toEqual(['caller.gd:undo']);
    for (const from of ['on_field', 'on_chain', 'on_class']) expect(targets(graph, from, 'references')).toEqual(['service.gd:undo']);
    for (const from of ['bare', 'on_self', 'on_field', 'on_chain', 'on_class']) expect(targets(graph, from, 'calls')).toEqual([]);
  });

  it('calls the method `call`, `call_deferred` or `callv` is called on, and the one an object\'s call names', async () => {
    const graph = await index({
      'service.gd': service,
      'other.gd': other,
      'caller.gd': [
        'extends Node',
        'var service: Service',
        'func run() -> void:',
        '\tservice.undo.call(true)',
        '\tself.service.undo.call_deferred(true)',
        '\tservice.child.undo.callv([true])',
        'func by_string(method: StringName) -> void:',
        '\tservice.child.call("undo", true)',
        '\tservice.child.callv("undo", [true])',
        '\tservice.child.callv(method, [true])',
        '\tundo.callv(method, [true])',
        'func undo(flag: bool) -> void:',
        '\tpass',
      ].join('\n'),
    });
    expect(targets(graph, 'run', 'calls')).toEqual(['service.gd:undo', 'service.gd:undo', 'service.gd:undo']);
    // Object's `call("undo")` and `callv("undo", args)` run that method; a name in a variable is not followed.
    expect(targets(graph, 'by_string', 'calls')).toEqual(['service.gd:undo', 'service.gd:undo']);
  });

  it('makes no edge for a field holding a Callable, or a binding that shadows a method', async () => {
    const graph = await index({
      'service.gd': service,
      'caller.gd': [
        'extends Node',
        'var service: Service',
        'var done: Callable',
        'func undo(flag: bool) -> void:',
        '\tpass',
        'func redo() -> void:',
        '\tpass',
        'func run(u: UndoRedo, redo: Callable) -> void:',
        '\tu.add_do_method(service.redo.bind(1))',
        '\tservice.redo.call()',
        '\tu.add_do_method(redo.bind(1))',
        '\tredo.call()',
        '\tredo.callv([1])',
        '\tu.add_do_method(done.bind(1))',
        '\tvar undo := done',
        '\tu.add_do_method(undo.bind(1))',
      ].join('\n'),
    });
    expect(targets(graph, 'run', 'references')).toEqual([]);
    expect(targets(graph, 'run', 'calls')).toEqual([]);
  });
});

describe('a scene\'s instance', () => {
  const callers = (graph: CodeGraph, file: string, method: string) => {
    const target = graph.getNodesInFile(file).find((n) => n.name === method && n.kind === 'method')!;
    return graph.getCallers(target.id).filter((c) => c.edge.kind === 'calls').map((c) => c.node.name).sort();
  };
  const point = 'extends Control\nfunc initiate() -> void:\n\tpass';
  const scene = (root: string | null, extra: string[] = []) => [
    '[gd_scene format=3]',
    ...(root ? [`[ext_resource type="Script" path="res://${root}" id="1"]`] : []),
    '[ext_resource type="Script" path="res://child.gd" id="2"]',
    '[node name="Point" type="Control"]',
    ...(root ? ['script = ExtResource("1")'] : []),
    '[node name="Child" type="Control" parent="."]',
    'script = ExtResource("2")',
    ...extra,
  ].join('\n');
  const caller = [
    'extends Node',
    'const POINT = preload("res://point.tscn")',
    'func from_constant() -> void:',
    '\tPOINT.instantiate().initiate()',
    'func from_preload() -> void:',
    '\tpreload("res://point.tscn").instantiate().initiate()',
    'func from_local() -> void:',
    '\tvar p := POINT.instantiate()',
    '\tp.initiate()',
    'func on_scene() -> void:',
    '\tPOINT.initiate()',
  ].join('\n');

  it('is an instance of the script on its root node', async () => {
    const graph = await index({
      'project.godot': '[application]',
      'point.tscn': scene('point.gd'),
      'point.gd': point,
      'child.gd': point,
      'caller.gd': caller,
    });
    expect(callers(graph, 'point.gd', 'initiate')).toEqual(['from_constant', 'from_local', 'from_preload']);
    expect(callers(graph, 'child.gd', 'initiate')).toEqual([]);
  });

  it('reaches the root script of a scene its root instances', async () => {
    const graph = await index({
      'project.godot': '[application]',
      'base.tscn': scene('point.gd'),
      'point.tscn': [
        '[gd_scene format=3]',
        '[ext_resource type="PackedScene" path="res://base.tscn" id="1"]',
        '[node name="Point" instance=ExtResource("1")]',
      ].join('\n'),
      'point.gd': point,
      'child.gd': point,
      'caller.gd': caller,
    });
    expect(callers(graph, 'point.gd', 'initiate')).toEqual(['from_constant', 'from_local', 'from_preload']);
  });

  it('has no edge when the root has no script, whatever a child runs', async () => {
    const graph = await index({
      'project.godot': '[application]',
      'point.tscn': scene(null),
      'child.gd': point,
      'caller.gd': caller,
    });
    expect(callers(graph, 'child.gd', 'initiate')).toEqual([]);
  });
});

describe('a constructor', () => {
  it('is `_init`, whose parameter defaults run as its own code', async () => {
    const graph = await index({
      'image.gd': ['class_name Img', 'func _init() -> void:', '\tpass'].join('\n'),
      'cel.gd': [
        'class_name Cel',
        'func _init(img := Img.new(), n = count()) -> void:',
        '\tpass',
        'func count() -> int:',
        '\treturn 1',
      ].join('\n'),
    });
    const edges = (graph as any).db.db
      .prepare(`SELECT e.kind k, t.qualified_name t FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        WHERE s.qualified_name = 'Cel::_init' AND e.kind != 'contains' ORDER BY 1, 2`)
      .all()
      .map((r: any) => `${r.k} ${r.t}`);
    expect(edges).toEqual(['calls Cel::count', 'instantiates Img', 'instantiates Img::_init']);
  });
});

describe('what an edge is not', () => {
  const edges = (graph: CodeGraph, file: string, from: string, kind: 'calls' | 'references') => {
    const source = graph.getNodesInFile(file).find((n) => n.name === from && n.kind === 'method')!;
    return graph.getOutgoingEdges(source.id).filter((e) => e.kind === kind)
      .map((e) => graph.getNode(e.target)!).map((n) => `${n.filePath}:${n.name}`).sort();
  };
  const callers = (graph: CodeGraph, file: string, method: string) => {
    const target = graph.getNodesInFile(file).find((n) => n.name === method && n.kind === 'method')!;
    return graph.getCallers(target.id).filter((c) => c.edge.kind === 'calls').map((c) => c.node.name).sort();
  };
  const battle = 'class_name Battle\nextends RefCounted\nfunc plan() -> void:\n\tpass';
  const other = 'class_name Other\nextends RefCounted\nfunc plan() -> void:\n\tpass';

  it('keeps what `X.new()` makes in a binding written with `=` only while nothing gives it another type', async () => {
    const graph = await index({
      'battle.gd': battle,
      'other.gd': other,
      'caller.gd': [
        'class_name Caller',
        'extends Node',
        'var field = Battle.new()',
        'var kept = Battle.new()',
        'func reassigned_local() -> void:',
        '\tvar b = Battle.new()',
        '\tb = Other.new()',
        '\tb.plan()',
        'func same_type() -> void:',
        '\tvar b = Battle.new()',
        '\tb = Battle.new()',
        '\tb = null',
        '\tb.plan()',
        'func inferred() -> void:',
        '\tvar b := Battle.new()',
        '\tb.plan()',
        'func typed() -> void:',
        '\tvar b: Battle = Battle.new()',
        '\tb.plan()',
        'func field_reassigned() -> void:',
        '\tfield.plan()',
        'func elsewhere() -> void:',
        '\tself.field = Other.new()',
        '\tkept.plan()',
        'func shadowed() -> void:',
        '\tvar kept = 1',
        '\tkept = 2',
        'func param(p = Battle.new()) -> void:',
        '\tp = Other.new()',
        '\tp.plan()',
        'func param_kept(p = Battle.new()) -> void:',
        '\tp.plan()',
      ].join('\n'),
      'user.gd': 'extends Node\nvar c: Caller\nfunc through() -> void:\n\tc.field.plan()\n\tc.kept.plan()',
    });
    expect(callers(graph, 'battle.gd', 'plan')).toEqual(['elsewhere', 'inferred', 'param_kept', 'same_type', 'through', 'typed']);
    expect(edges(graph, 'user.gd', 'through', 'calls')).toEqual(['battle.gd:plan']);
    expect(callers(graph, 'other.gd', 'plan')).toEqual([]);
  });

  it('reads a name a script\'s enum takes as no global class', async () => {
    const graph = await index({
      'battle.gd': 'class_name Battle\nextends RefCounted\nstatic func keys() -> Array:\n\treturn []',
      'other.gd': 'class_name Other\nextends RefCounted\nstatic func keys() -> Array:\n\treturn []',
      'by_enum.gd': 'extends Node\nenum Battle { A, B }\nfunc run() -> void:\n\tBattle.keys()',
      'by_value.gd': 'extends Node\nenum { Battle }\nfunc run() -> void:\n\tBattle.keys()',
      'by_inner.gd': 'extends Node\nclass Battle:\n\tstatic func keys() -> Array:\n\t\treturn []\nfunc run() -> void:\n\tBattle.keys()',
      'by_constant.gd': 'extends Node\nconst Battle = preload("res://other.gd")\nfunc run() -> void:\n\tBattle.keys()',
      'global.gd': 'extends Node\nfunc run() -> void:\n\tBattle.keys()',
    });
    expect(edges(graph, 'by_enum.gd', 'run', 'calls')).toEqual([]);
    expect(edges(graph, 'by_value.gd', 'run', 'calls')).toEqual([]);
    expect(edges(graph, 'by_inner.gd', 'run', 'calls')).toEqual(['by_inner.gd:keys']);
    expect(edges(graph, 'by_constant.gd', 'run', 'calls')).toEqual(['other.gd:keys']);
    expect(edges(graph, 'global.gd', 'run', 'calls')).toEqual(['battle.gd:keys']);
  });

  // Godot 4 lets a script declare `emit`, and Godot 3 also `emit_signal` and `connect`.
  it('calls a project method named `emit`, `emit_signal` or `connect`, and reads no signal there', async () => {
    const graph = await index({
      'bus.gd': [
        'class_name Bus',
        'extends Node',
        'signal fired',
        'func emit(v) -> void:',
        '\tpass',
        'func relay() -> void:',
        '\tself.emit(2)',
        'func fire_bus() -> void:',
        '\tfired.emit()',
      ].join('\n'),
      'caller.gd': [
        'extends Node',
        'signal fired',
        'var out: Bus',
        'func emit_signal(name, v = null) -> void:',
        '\tpass',
        'func connect(a, b, c = 0) -> int:',
        '\treturn 0',
        'func send() -> void:',
        '\tout.emit(1)',
        'func fire_self() -> void:',
        '\temit_signal("fired")',
        'func wire() -> void:',
        '\tconnect("fired", _on_fired)',
        '\tout.fired.connect(_on_fired)',
        'func _on_fired() -> void:',
        '\tpass',
      ].join('\n'),
    });
    expect(edges(graph, 'caller.gd', 'fire_self', 'references')).toEqual([]);
    expect(edges(graph, 'caller.gd', 'fire_self', 'calls')).toEqual(['caller.gd:emit_signal']);
    expect(edges(graph, 'caller.gd', 'wire', 'calls')).toEqual(['caller.gd:connect']);
    expect(edges(graph, 'caller.gd', 'send', 'calls')).toEqual(['bus.gd:emit']);
    expect(edges(graph, 'bus.gd', 'relay', 'calls')).toEqual(['bus.gd:emit']);
    // The signal a signal's own `connect` registers with is still read.
    expect(edges(graph, 'bus.gd', 'fire_bus', 'calls')).toEqual(['caller.gd:_on_fired']);
  });

  it('takes a parameter or a binding in view for the value it holds, not a method of its name', async () => {
    const graph = await index({
      'caller.gd': [
        'extends Node',
        'signal done',
        'func _go() -> void:',
        '\tpass',
        'func by_param(_go: Callable) -> void:',
        '\tdone.connect(_go)',
        '\tdone.connect(_go.bind(1))',
        '\t_go.call()',
        '\t_go.rpc()',
        'func by_local() -> void:',
        '\tvar _go := func(): pass',
        '\tdone.connect(_go)',
        'func by_lambda() -> void:',
        '\tvar l := func(_go: Callable): done.connect(_go)',
        'func by_for(list: Array) -> void:',
        '\tfor _go in list:',
        '\t\tdone.connect(_go)',
        // A bare call runs the method whatever a binding of its name holds.
        'func on_self(_go: Callable) -> void:',
        '\tdone.connect(self._go)',
        '\t_go()',
        'func by_method() -> void:',
        '\tdone.connect(_go)',
        '\t_go.rpc()',
      ].join('\n'),
    });
    const go = (from: string, kind: 'calls' | 'references') => edges(graph, 'caller.gd', from, kind).filter((t) => t === 'caller.gd:_go');
    for (const from of ['by_param', 'by_local', 'by_lambda', 'by_for']) {
      expect(go(from, 'references')).toEqual([]);
      expect(go(from, 'calls')).toEqual([]);
    }
    expect(go('on_self', 'references')).toEqual(['caller.gd:_go']);
    expect(go('on_self', 'calls')).toEqual(['caller.gd:_go']);
    expect(go('by_method', 'references')).toEqual(['caller.gd:_go']);
    expect(go('by_method', 'calls')).toEqual(['caller.gd:_go']);
  });

  it('takes a parameter of `_init` for a binding, as a parameter of any other function', async () => {
    const graph = await index({
      'wall.gd': 'class_name Wall\nextends RefCounted\nfunc knock() -> void:\n\tpass',
      'door.gd': 'class_name Door\nextends RefCounted\nfunc knock() -> void:\n\tpass',
      'caller.gd': [
        'extends Node',
        'signal done',
        'var target: Door',
        'func _go() -> void:',
        '\tpass',
        'func _init(_go: Callable, target: Wall) -> void:',
        '\tdone.connect(_go)',
        '\t_go.rpc()',
        '\ttarget.knock()',
      ].join('\n'),
    });
    expect(edges(graph, 'caller.gd', '_init', 'references')).toEqual(['caller.gd:done']);
    expect(edges(graph, 'caller.gd', '_init', 'calls')).toEqual(['wall.gd:knock']);
  });

  it('runs the builtin for a bare call of its name, and the project method only through `self.`', async () => {
    const graph = await index({
      'caller.gd': [
        'extends Node',
        'func range(n: int) -> Array:',
        '\treturn []',
        'func print(v) -> void:',
        '\tpass',
        'func bare() -> void:',
        '\trange(3)',
        '\tprint(1)',
        'func on_self() -> void:',
        '\tself.range(3)',
        '\tself.print(1)',
      ].join('\n'),
    });
    expect(edges(graph, 'caller.gd', 'bare', 'calls')).toEqual([]);
    expect(edges(graph, 'caller.gd', 'on_self', 'calls')).toEqual(['caller.gd:print', 'caller.gd:range']);
  });
});

describe('a signal by its name, and a type test', () => {
  const edges = (graph: CodeGraph, from: string, kind: 'calls' | 'references') => {
    const source = graph.getNodesInFile('caller.gd').find((n) => n.name === from && n.kind === 'method')!;
    return graph.getOutgoingEdges(source.id).filter((e) => e.kind === kind)
      .map((e) => graph.getNode(e.target)!).filter((n) => n.filePath !== 'caller.gd')
      .map((n) => `${n.filePath}:${n.name}`).sort();
  };
  const player = 'class_name Player\nextends CharacterBody2D\nsignal died\nfunc hit() -> void:\n\tpass';

  it('reads a signal on a value declared as Object, Node or RefCounted as the one of that name a script it can hold declares', async () => {
    const graph = await index({
      'player.gd': player,
      'tools.gd': 'extends Node\nsignal color_changed\nsignal twice',
      'brush.gd': 'extends Node2D\nsignal twice',
      'model.gd': 'class_name Model\nextends Resource\nsignal saved',
      'counter.gd': 'class_name Counter\nsignal counted',
      'caller.gd': [
        'extends Node',
        'func by_node(n: Node) -> void:',
        '\tn.died.connect(_on)',
        '\tn.color_changed.emit()',
        'func by_object(o: Object) -> void:',
        '\to.saved.connect(_on)',
        '\to.died.emit()',
        'func by_ref(r: RefCounted) -> void:',
        '\tr.counted.connect(_on)',
        '\tr.died.connect(_on)',
        'func not_a_node(n: Node) -> void:',
        '\tn.saved.connect(_on)',
        '\tn.counted.emit()',
        'func two(n: Node) -> void:',
        '\tn.twice.emit()',
        'func concrete(t: Timer) -> void:',
        '\tt.died.connect(_on)',
        'func _on() -> void:',
        '\tpass',
      ].join('\n'),
    });
    expect(edges(graph, 'by_node', 'references')).toEqual(['player.gd:died', 'tools.gd:color_changed']);
    expect(edges(graph, 'by_object', 'references')).toEqual(['model.gd:saved', 'player.gd:died']);
    expect(edges(graph, 'by_ref', 'references')).toEqual(['counter.gd:counted']);
    expect(edges(graph, 'not_a_node', 'references')).toEqual([]);
    expect(edges(graph, 'two', 'references')).toEqual([]);
    expect(edges(graph, 'concrete', 'references')).toEqual([]);
  });

  it('takes a value a type test narrows for that class, in its branch and after a test that leaves', async () => {
    const graph = await index({
      'player.gd': player,
      'tools.gd': 'extends Node\nsignal color_changed',
      'caller.gd': [
        'extends Node',
        'func branches(n: Node) -> void:',
        '\tif n is Player:',
        '\t\tn.hit()',
        '\t\tn.died.connect(_on)',
        '\telif n is ColorPickerButton:',
        '\t\tn.color_changed.emit(Color.RED)',
        '\telse:',
        '\t\tn.hit()',
        'func in_else(n: Node) -> void:',
        '\tif n is ColorPickerButton:',
        '\t\tpass',
        '\telse:',
        '\t\tn.color_changed.emit()',
        'func with_and(n: Node, x: bool) -> void:',
        '\tif x and (n is Player):',
        '\t\tn.hit()',
        'func with_or(n: Node, x: bool) -> void:',
        '\tif x or n is Player:',
        '\t\tn.hit()',
        'func is_not(n: Node) -> void:',
        '\tif n is not Player:',
        '\t\tn.hit()',
        'func untyped(n) -> void:',
        '\tif n is Player:',
        '\t\tvar p = n',
        '\t\tp.hit()',
        'func reassigned(n: Node, m: Node) -> void:',
        '\tif n is Player:',
        '\t\tn = m',
        '\t\tn.hit()',
        'func by_lambda(n: Node) -> void:',
        '\tif n is Player:',
        '\t\tvar f := func(n: Node): n.hit()',
        'func leaves(n: Node) -> void:',
        '\tif n is not Player:',
        '\t\treturn',
        '\tn.hit()',
        'func continues(list: Array) -> void:',
        '\tfor n in list:',
        '\t\tif not n is Player or n.is_queued_for_deletion():',
        '\t\t\t# a comment after the leaving statement',
        '\t\t\tcontinue',
        '\t\t\t# and after',
        '\t\tn.hit()',
        'func stays(n: Node) -> void:',
        '\tif not n is Player:',
        '\t\tprint(1)',
        '\tn.hit()',
        'func with_else(n: Node) -> void:',
        '\tif not n is Player:',
        '\t\treturn',
        '\telse:',
        '\t\tpass',
        '\tn.hit()',
        'func before(n: Node) -> void:',
        '\tn.hit()',
        '\tif not n is Player:',
        '\t\treturn',
        'func _on() -> void:',
        '\tpass',
      ].join('\n'),
    });
    expect(edges(graph, 'branches', 'calls')).toEqual(['player.gd:hit']);
    expect(edges(graph, 'branches', 'references')).toEqual(['player.gd:died']);
    expect(edges(graph, 'in_else', 'references')).toEqual(['tools.gd:color_changed']);
    for (const from of ['with_and', 'untyped', 'leaves', 'continues']) expect(edges(graph, from, 'calls')).toEqual(['player.gd:hit']);
    for (const from of ['with_or', 'is_not', 'reassigned', 'by_lambda', 'stays', 'with_else', 'before']) {
      expect(edges(graph, from, 'calls')).toEqual([]);
    }
  });
});
