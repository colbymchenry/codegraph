/**
 * Which function a Dart call reaches follows from the types of the values
 * where it is written (src/resolution/dart): a declared type, what an
 * initializer makes, what a test has shown, what a closure is handed, the
 * elements of a list. A call that goes to the SDK's or another package's
 * function links nothing, even where the project has one function of that
 * name, and a guess by name alone, where a receiver's type is not to be found,
 * says that it is one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { resolveDartCall } from '../src/resolution/dart/calls';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

const pubspec = (name: string, deps = ''): string => `name: ${name}\nenvironment:\n  sdk: ^3.5.0\ndependencies:\n${deps}`;

async function index(files: string | Record<string, string>): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dart-call-types-'));
  const all = typeof files === 'string' ? { 'pubspec.yaml': pubspec('app'), 'lib/app.dart': files } : files;
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return (cg = await CodeGraph.init(root, { index: true }));
}

/** What a function calls: `Type::method` or `function` of each target, with `?` after a doubtful one. */
function calls(graph: CodeGraph, from: string, withFile = false): string[] {
  const out = new Set<string>();
  for (const node of graph.getNodesByName(from)) {
    for (const edge of graph.getOutgoingEdges(node.id)) {
      if (edge.kind !== 'calls') continue;
      const target = graph.getNode(edge.target)!;
      if (target.kind === 'class') continue; // a constructor without a name
      const confidence = (edge.metadata?.confidence as number | undefined) ?? 1;
      out.add((withFile ? `${target.filePath} ` : '') + target.qualifiedName + (confidence < 0.8 ? '?' : ''));
    }
  }
  return [...out].sort();
}

/** How sure a function's calls are, by the name they are made under. */
function sureness(graph: CodeGraph, from: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const node of graph.getNodesByName(from)) {
    for (const edge of graph.getOutgoingEdges(node.id)) if (edge.kind === 'calls') out[graph.getNode(edge.target)!.name] = edge.metadata?.confidence as number;
  }
  return out;
}

/** Two classes with the same methods, so that only a type can tell which is meant. */
const PETS = `
class Cat { void feed() {} Cat twin() => this; String name() => ''; }
class Dog { void feed() {} Dog twin() => this; String name() => ''; }
Cat cat() => Cat();
Future<Dog> laterDog() async => Dog();
Stream<Cat> cats() async* {}
`;

describe('a Dart call on a value of the project', () => {
  it('follows declared types, initializers, returns and fields', async () => {
    const graph = await index(`${PETS}
class Home {
  Home(this.first, {required this.second});
  Home.of(Cat c) : first = c, second = Dog();
  factory Home.empty() => Home(Cat(), second: Dog());
  final Cat first;
  Dog second;
  late final third = second.twin();
  Dog get guard => second;
  set guard(Dog d) { d.feed(); }
  void fields() { first.feed(); }
  void others() { this.second.feed(); third.feed(); guard.feed(); }
}
void annotated(Dog d) { d.feed(); }
void inferred() { final c = cat().twin(); c.feed(); }
void assigned() { Dog d; d = Dog(); d.twin().twin().feed(); }
void made() { Home.of(cat()).second.feed(); }
void factory_() { var h = Home.empty(); h.first.feed(); }
void nullable(Home? h) { h?.first.feed(); h!.second.feed(); }
void either(bool b) { (b ? cat() : Cat()).feed(); }
void otherwise(Cat? c) { (c ?? Cat()).feed(); }
void joined(bool b) { (b ? <Cat>[] : <Cat>{}).first.feed(); }
`);
    expect(calls(graph, 'fields')).toEqual(['Cat::feed']);
    expect(calls(graph, 'others')).toEqual(['Dog::feed']);
    expect(calls(graph, 'annotated')).toEqual(['Dog::feed']);
    expect(calls(graph, 'inferred')).toEqual(['Cat::feed', 'Cat::twin', 'cat']);
    expect(calls(graph, 'assigned')).toEqual(['Dog::feed', 'Dog::twin']);
    expect(calls(graph, 'made')).toEqual(['Dog::feed', 'Home::of', 'cat']);
    expect(calls(graph, 'factory_')).toEqual(['Cat::feed', 'Home::empty']);
    expect(calls(graph, 'nullable')).toEqual(['Cat::feed', 'Dog::feed']);
    expect(calls(graph, 'either')).toEqual(['Cat::feed', 'cat']);
    expect(calls(graph, 'otherwise')).toEqual(['Cat::feed']);
    expect(calls(graph, 'joined')).toEqual(['Cat::feed']);
  });

  it('follows the elements of collections, futures and streams, and what closures are handed', async () => {
    const graph = await index(`${PETS}
typedef OnDog = void Function(Dog dog);
void listen(OnDog f) {}
T pick<T>(List<T> all) => all.first;
R swap<T, R>(T t, R Function(T) f) => f(t);
void loop(List<Dog> all) { for (final d in all) { d.feed(); } }
Future<void> waited() async { (await laterDog()).feed(); final d = await laterDog(); d.twin(); }
Future<void> streamed() async { await for (final c in cats()) { c.feed(); } }
void then() { laterDog().then((d) => d.feed()); }
void mapped(Map<String, List<Cat>> m) { m.forEach((k, v) => v.first.feed()); m['a']?.last.twin(); }
void chained(List<Dog> all) { all.where((d) => true).map((d) => d.twin()).toList()[0].feed(); }
void folded(List<Dog> all) { all.fold(Cat(), (c, d) => c.twin()).feed(); }
void handed() { listen((d) => d.feed()); }
void generic(List<Cat> all) { pick(all).feed(); }
void swapped() { swap(cat(), (c) => Dog()).feed(); }
void literal() { final all = [Cat(), Cat()]; all.first.feed(); for (final e in {'a': Dog()}.entries) { e.value.twin(); } }
void torn(List<Dog> all) { final f = cat; f().feed(); }
`);
    expect(calls(graph, 'loop')).toEqual(['Dog::feed']);
    expect(calls(graph, 'waited')).toEqual(['Dog::feed', 'Dog::twin', 'laterDog']);
    expect(calls(graph, 'streamed')).toEqual(['Cat::feed', 'cats']);
    expect(calls(graph, 'then')).toEqual(['Dog::feed', 'laterDog']);
    expect(calls(graph, 'mapped')).toEqual(['Cat::feed', 'Cat::twin']);
    expect(calls(graph, 'chained')).toEqual(['Dog::feed', 'Dog::twin']);
    expect(calls(graph, 'folded')).toEqual(['Cat::feed', 'Cat::twin']);
    expect(calls(graph, 'handed')).toEqual(['Dog::feed', 'listen']);
    expect(calls(graph, 'generic')).toEqual(['Cat::feed', 'pick']);
    expect(calls(graph, 'swapped')).toEqual(['Dog::feed', 'cat', 'swap']);
    expect(calls(graph, 'literal')).toEqual(['Cat::feed', 'Dog::twin']);
    expect(calls(graph, 'torn')).toEqual(['Cat::feed']);
  });

  it('follows tests, casts, patterns and records', async () => {
    const graph = await index(`${PETS}
class Box { Object? _held; Object? shown; Box(this._held, this.shown);
  void kept() { if (_held is Dog) (_held as Dog).feed(); }
}
sealed class Shape {}
class Circle extends Shape { Circle(this.pet); final Cat pet; void draw() {} }
class Square extends Shape { Square(this.pet); final Dog pet; void draw() {} }
(Cat, {Dog dog}) pair() => (Cat(), dog: Dog());
void tested(Object o) { if (o is Dog) { o.feed(); } }
void returned(Object o) { if (o is! Cat) return; o.feed(); }
void both(Object o) { if (o is Dog && o.name() == '') {} }
void cast(Object o) { (o as Cat).feed(); o.twin(); }
void cased(Object o) { if (o case Dog d) { d.feed(); } }
void fell(Object o) { if (o is Dog) { o = Cat(); } }
void switched(Shape s) {
  switch (s) { case Circle(:final pet): pet.feed(); case Square(pet: var p): p.twin(); }
}
String chosen(Shape s) => switch (s) { Circle() => s.pet.name(), Square(:var pet) => pet.name() };
void record() { final (c, dog: d) = pair(); c.feed(); d.twin(); }
void fieldOf() { pair().$1.feed(); pair().dog.twin(); }
void listed(List<Cat> all) { if (all case [final a, ...]) { a.feed(); } }
`);
    expect(calls(graph, 'tested')).toEqual(['Dog::feed']);
    expect(calls(graph, 'returned')).toEqual(['Cat::feed']);
    expect(calls(graph, 'both')).toEqual(['Dog::name']);
    expect(calls(graph, 'cast')).toEqual(['Cat::feed', 'Cat::twin']);
    expect(calls(graph, 'cased')).toEqual(['Dog::feed']);
    expect(calls(graph, 'kept')).toEqual(['Dog::feed']);
    expect(calls(graph, 'switched')).toEqual(['Cat::feed', 'Dog::twin']);
    expect(calls(graph, 'chosen')).toEqual(['Cat::name', 'Dog::name']);
    expect(calls(graph, 'record')).toEqual(['Cat::feed', 'Dog::twin', 'pair']);
    expect(calls(graph, 'fieldOf')).toEqual(['Cat::feed', 'Dog::twin', 'pair']);
    expect(calls(graph, 'listed')).toEqual(['Cat::feed']);
  });

  it('follows classes, mixins, super, generics of a class, enums and callable objects', async () => {
    const graph = await index(`${PETS}
abstract class Keeper<T> { T get pet; void tend() { start(); } void start() {} void end() {} static Keeper<Cat> cats() => CatKeeper(); }
mixin Loud on Keeper<Cat> { void start() {} void shout() { end(); } }
mixin Quiet { void end() {} }
class CatKeeper extends Keeper<Cat> with Loud, Quiet {
  CatKeeper();
  @override
  Cat get pet => Cat();
  @override
  void tend() { super.tend(); start(); end(); shout(); }
}
class DogKeeper implements Keeper<Dog> { DogKeeper.named(); Dog get pet => Dog(); void tend() {} void start() {} void end() {} }
class Ask { bool call(Dog d) => true; }
enum Size { small, large; void grow() {} static Size largest() => large; }
void inherited(CatKeeper k) { k.pet.feed(); k.start(); k.end(); }
void named() { DogKeeper.named().pet.feed(); }
void abstractly(Keeper<Dog> k) { k.tend(); k.pet.feed(); }
void statics() { Keeper.cats().pet.twin(); }
void bounded<K extends Keeper<Dog>>(K k) { k.pet.feed(); }
void callable(Ask ask) { ask(Dog()); }
void sized() { Size.small.grow(); Size.largest().grow(); Size.values.first.grow(); }
`);
    expect(calls(graph, 'inherited')).toEqual(['Cat::feed', 'CatKeeper::pet', 'Loud::start', 'Quiet::end']);
    expect(calls(graph, 'named')).toEqual(['Dog::feed', 'DogKeeper::named']);
    expect(calls(graph, 'abstractly')).toEqual(['Dog::feed', 'Keeper::tend']);
    expect(calls(graph, 'statics')).toEqual(['Cat::twin', 'Keeper::cats']);
    expect(calls(graph, 'bounded')).toEqual(['Dog::feed']);
    expect(calls(graph, 'callable')).toEqual(['Ask::call']);
    expect(calls(graph, 'sized')).toEqual(['Size::grow', 'Size::largest']);
    expect(calls(graph, 'shout')).toEqual(['Keeper::end']);
    // Of `tend`: Keeper's own calls Keeper's `start`, CatKeeper's the mixins'.
    expect(calls(graph, 'tend')).toEqual(['Keeper::start', 'Keeper::tend', 'Loud::shout', 'Loud::start', 'Quiet::end']);
  });

  it('follows cascades, extensions and extension types', async () => {
    const graph = await index(`${PETS}
class Pen { final List<Cat> cats = []; final Dog dog = Dog(); void open() {} void paint(int c) {} Pen copy() => this; }
extension Feeding on Cat { void spoil() { feed(); twin().feed(); } }
extension Listed<T> on List<T> { T second() => this[1]; void tidy() {} }
extension on String { void shout() {} }
extension type Id(Dog dog) { void check() { dog.feed(); } }
void cascade() { Pen()..open()..dog.feed()..paint(1); }
void cascadeOn(Pen? p) { p?..open()..copy().paint(2); final q = Pen()..paint(3); q.open(); }
void extended(List<Cat> all) { all.second().spoil(); all.tidy(); }
void wrapped(Id id) { id.check(); id.dog.twin(); }
void text() { 'a'.shout(); 'a'.trim().shout(); }
void explicit(Cat c) { Feeding(c).spoil(); }
`);
    expect(calls(graph, 'spoil')).toEqual(['Cat::feed', 'Cat::twin']);
    expect(calls(graph, 'check')).toEqual(['Dog::feed']);
    expect(calls(graph, 'cascade')).toEqual(['Dog::feed', 'Pen::open', 'Pen::paint']);
    expect(calls(graph, 'cascadeOn')).toEqual(['Pen::copy', 'Pen::open', 'Pen::paint']);
    expect(calls(graph, 'extended')).toEqual(['Feeding::spoil', 'Listed::second', 'Listed::tidy']);
    expect(calls(graph, 'wrapped')).toEqual(['Dog::twin', 'Id::check']);
    expect(calls(graph, 'text').length).toBe(1);
    expect(calls(graph, 'explicit')).toEqual(['Feeding::spoil']);
  });
});

describe('a Dart name', () => {
  it('means the default of a conditional import', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app'),
      'lib/io.dart': 'class Store { void open() {} }\nStore store() => Store();\n',
      'lib/none.dart': 'class Store { void open() {} }\nStore store() => Store();\n',
      'lib/app.dart': `import 'none.dart' if (dart.library.io) 'io.dart';\nvoid use(Store s) { s.open(); store().open(); }\n`,
    });
    expect(calls(graph, 'use', true)).toEqual(['lib/none.dart Store::open', 'lib/none.dart store']);
  });

  it('means what the file imports, by prefix, show, hide, export, part and package', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app', '  tools:\n    path: packages/tools\n'),
      'packages/tools/pubspec.yaml': pubspec('tools'),
      'packages/tools/lib/tools.dart': `export 'src/hammer.dart' show hit, Hammer;\nexport 'src/saw.dart' hide cut;\n`,
      'packages/tools/lib/src/hammer.dart': 'void hit() {}\nvoid miss() {}\nclass Hammer { void swing() {} }\n',
      'packages/tools/lib/src/saw.dart': 'void cut() {}\nvoid rip() {}\n',
      'lib/local.dart': `void hit() {}\nvoid miss() {}\nvoid cut() {}\nvoid rip() {}\nclass Hammer { void swing() {} }\n`,
      'lib/prefixed.dart': `import 'package:tools/tools.dart' as t;\nimport 'local.dart';\nvoid one() { t.hit(); hit(); t.Hammer().swing(); Hammer().swing(); }\n`,
      'lib/shown.dart': `import 'package:tools/tools.dart' show rip;\nimport 'local.dart' hide rip;\nvoid two() { rip(); cut(); }\n`,
      'lib/whole.dart': `import 'package:app/local.dart';\npart 'piece.dart';\nvoid _own() {}\n`,
      'lib/piece.dart': `part of 'whole.dart';\nvoid three() { miss(); _own(); }\n`,
      'lib/unseen.dart': `import 'package:tools/tools.dart';\nvoid four() { miss(); cut(); hit(); }\n`,
    });
    expect(calls(graph, 'one', true)).toEqual([
      'lib/local.dart Hammer::swing', 'lib/local.dart hit',
      'packages/tools/lib/src/hammer.dart Hammer::swing', 'packages/tools/lib/src/hammer.dart hit',
    ]);
    expect(calls(graph, 'two', true)).toEqual(['lib/local.dart cut', 'packages/tools/lib/src/saw.dart rip']);
    expect(calls(graph, 'three', true)).toEqual(['lib/local.dart miss', 'lib/whole.dart _own']);
    expect(calls(graph, 'four', true).filter((c) => !c.endsWith('?'))).toEqual(['packages/tools/lib/src/hammer.dart hit']);
  });

  it('of a local, a parameter or a member hides the function of that name', async () => {
    const graph = await index(`
void run() {}
void save(int x) {}
class Base { void run() {} void rest() {} }
class Task { void run() {} void goes() { run(); } }
class Job extends Base { void rests() { rest(); } void go() { run(); } void held(void Function() run) { run(); } }
void hides(void Function() run) { run(); }
void inner() { void run() {} run(); }
void after() { { final run = () {}; run(); } run(); }
`);
    // What the file declares comes before what a class inherits, and after what it has itself.
    expect(calls(graph, 'go')).toEqual(['run']);
    expect(calls(graph, 'goes')).toEqual(['Task::run']);
    expect(calls(graph, 'rests')).toEqual(['Base::rest']);
    expect(calls(graph, 'held')).toEqual([]);
    expect(calls(graph, 'hides')).toEqual([]);
    expect(calls(graph, 'inner').filter((c) => c === 'run')).toEqual([]);
    expect(calls(graph, 'after')).toEqual(['run']);
  });
});

describe('a Dart call that leaves the project', () => {
  it('is no project method where the value is the SDK\'s, however it got there', async () => {
    const graph = await index(`
class Table { void add(int x) {} void trim() {} void forEach(int x) {} int length() => 0; void close() {} void then(int x) {} }
class Held { final Map<String, List<String>> names = {}; final _all = <int>[];
  void field() { names['a']!.add('b'); _all.add(1); }
  void nested() { names.forEach((k, v) { k.trim(); v.map((s) => s.trim()).toList().add(''); }); }
}
void local() { final all = []; all.add(1); final s = 'a\${1}b'; s.trim(); [1].forEach((x) {}); }
Future<void> later(Future<int> f) async { f.then((x) {}); }
void mine(Table t) { t.add(1); t.trim(); }
`);
    for (const fn of ['field', 'nested', 'local', 'later']) expect(calls(graph, fn), fn).toEqual([]);
    expect(calls(graph, 'mine')).toEqual(['Table::add', 'Table::trim']);
  });

  it('is no project method where the value is another package\'s, unless a project extension adds it', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app', '  remote: ^1.0.0\n'),
      'lib/app.dart': `
import 'package:remote/remote.dart';
class Cache { void fetch() {} void flush() {} }
extension Extra on Client { void warm() {} }
void direct(Client c) { c.fetch(); c.warm(); }
void made() { final c = Client(); c.flush(); connect().fetch(); }
class Mine extends Client { void own() { fetch(); } void flush() {} void again() { flush(); } }
`,
    });
    expect(calls(graph, 'direct')).toEqual(['Extra::warm']);
    expect(calls(graph, 'made')).toEqual([]);
    expect(calls(graph, 'own')).toEqual([]);
    expect(calls(graph, 'again')).toEqual(['Mine::flush']);
  });

  it('is none where a function kept in a variable is called, or what an outside class is made by', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app', '  remote: ^1.0.0\n'),
      'lib/other.dart': 'class Client {}\nclass Timer {}\nclass Pool { void connect() {} void grow() {} }\nvoid grow() {}\n',
      'lib/app.dart': `
import 'dart:async';
import 'package:remote/remote.dart';
class Held { Held(this.grow); final void Function() grow; }
class Mine extends Client { Mine.up() : super.connect(); }
typedef Link = Client;
void kept(Held h) { h.grow(); }
void taken(void Function() grow, Function connect) { grow(); connect(); }
void made() { new Client(); new Client.connect(); Client.connect(); Link(); Timer(Duration.zero, () {}); new Timer(Duration.zero, () {}); }
`,
    });
    for (const fn of ['kept', 'taken', 'up', 'made']) {
      const links = graph.getNodesByName(fn).flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls' || e.kind === 'instantiates');
      expect(links.map((e) => graph.getNode(e.target)!.qualifiedName), fn).toEqual([]);
    }
  });
});

describe('how sure a link is', () => {
  it('goes by whether the types say it, leave it open, or only the name does', async () => {
    const graph = await index(`
class Cache { void evict() {} }
extension Caches on List<Cache> { void evictAll() {} }
void told(Cache c) { c.evict(); }
void open() { final all = [missing()]; all.evictAll(); }
void guessed(Cache c) { final found = missing(c); found.evict(); }
`);
    expect(sureness(graph, 'told')).toEqual({ evict: 0.95 });
    expect(sureness(graph, 'open')).toEqual({ evictAll: 0.7 });
    expect(sureness(graph, 'guessed')).toEqual({ evict: 0.5 });
  });

  it('is left to the name rules where a chain is longer than the stack', () => {
    const src = `class A { A b() => this; }\nvoid f(A a) { a${'.b()'.repeat(50000)}; }\n`;
    const context = {
      readFile: (f: string) => (f === 'lib/a.dart' ? src : null), fileExists: (f: string) => f === 'lib/a.dart', getAllFiles: () => ['lib/a.dart'],
      getNodesByName: () => [], getNodesInFile: () => [], getProjectRoot: () => '/app',
    } as unknown as ResolutionContext;
    const call = { fromNodeId: 'f', referenceName: 'a.b', referenceKind: 'calls', line: 2, column: 17, filePath: 'lib/a.dart', language: 'dart' } as UnresolvedRef;
    expect(resolveDartCall(call, context)).toBeUndefined();
  });

  it('is told in a function with a type that is made of itself', async () => {
    const graph = await index(`${PETS}
abstract class Ranked<T> { void rank() {} }
class Gold extends Ranked<Gold> {}
class Iron extends Ranked<Iron> {}
typedef Loop = Loop;
typedef Pair<T> = Map<T, Pair<T>>;
void loop(Loop l, Pair<int> p, Cat c) { c.feed(); }
void ranked(bool b) { (b ? Gold() : Iron()).rank(); }
`);
    expect(calls(graph, 'loop')).toEqual(['Cat::feed']);
    expect(calls(graph, 'ranked')).toEqual(['Ranked::rank']);
  });
});

describe('a Dart call on a value of unknown type', () => {
  it('is a guess by name, and marked as one', async () => {
    const graph = await index(`
class Cache { void evict() {} }
void loose(Cache c) { final found = missing(c); found.evict(); }
void sure(Cache c) { c.evict(); }
void cascaded() { missing((c) { c..evict(); }); }
void chained() { missing((c) { c.evict(); }); }
`);
    expect(calls(graph, 'loose')).toEqual(['Cache::evict?']);
    expect(calls(graph, 'sure')).toEqual(['Cache::evict']);
    // A cascade's calls say nothing more than their names.
    expect(calls(graph, 'cascaded')).toEqual([]);
    expect(calls(graph, 'chained')).toEqual(['Cache::evict?']);
  });

  it('is none for a member of every object, or a private one of another library', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app'),
      'lib/other.dart': `class Cache { void _evict() {} String toString() => ''; }\n`,
      'lib/app.dart': `import 'other.dart';\nvoid loose(c) { c.toString(); c._evict(); }\n`,
    });
    expect(calls(graph, 'loose')).toEqual([]);
  });
});

describe('a link that types only put in doubt', () => {
  it('is kept as a guess on a dynamic value, and on what an outside type holds of the project', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app', '  remote: ^1.0.0\n'),
      'lib/app.dart': `
import 'package:remote/remote.dart';
class Cache { void evict() {} }
class View extends Panel<Cache> { void shown() { final c = config; c.evict(); } }
class Plain extends Panel<int> { void other() { final c = config; c.evict(); } }
void loose(dynamic c) { final d = c; d.evict(); }
void boxed(Holder<Cache> h) { final c = h.value; c.evict(); }
void wrapped(Cache cache) { final h = Holder(cache); final c = h.value; c.evict(); }
void counted(Holder<int> h) { final c = h.value; c.evict(); }
`,
    });
    for (const fn of ['shown', 'loose', 'boxed', 'wrapped']) expect(calls(graph, fn), fn).toEqual(['Cache::evict?']);
    for (const fn of ['other', 'counted']) expect(calls(graph, fn), fn).toEqual([]);
  });

  it('is kept as a guess for an extension on an outside type that the value may be one of', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app', '  remote: ^1.0.0\n'),
      'lib/app.dart': `
import 'package:remote/remote.dart';
extension Checks on Response { void check() {} }
extension Texts on String { void shout() {} }
void same(Response r) { r.check(); }
Future<void> other(int s) async { final r = await StreamedResponse.from(s); r.check(); }
void text(String s) { s.check(); }
void noText(Response r) { r.shout(); }
`,
    });
    expect(calls(graph, 'same')).toEqual(['Checks::check']);
    expect(calls(graph, 'other')).toEqual(['Checks::check?']);
    expect(calls(graph, 'text')).toEqual([]);
    expect(calls(graph, 'noText')).toEqual([]);
  });

  it('is kept as a guess on what a generated part that is missing may declare', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app', '  remote: ^1.0.0\n'),
      'lib/app.dart': `
import 'package:remote/remote.dart';
part 'app.g.dart';
class Cache { void evict() {} }
class View extends _$View implements Panel {}
void generated(View v) { v.evict(); }
void named() { final found = Response.get(1); found.evict(); }
`,
    });
    expect(calls(graph, 'generated')).toEqual(['Cache::evict?']);
    // Nothing that is generated is called Response: it is the package's.
    expect(calls(graph, 'named')).toEqual([]);
  });

  it('is sure through an import\'s prefix, whatever else has that name', async () => {
    const graph = await index({
      'pubspec.yaml': pubspec('app', '  remote: ^1.0.0\n'),
      'lib/log.dart': 'void fine(String s) {}\n',
      'lib/tree.dart': 'void grow() {}\n',
      'lib/app.dart': `
import 'package:remote/remote.dart';
import 'log.dart' as log;
import 'tree.dart' as tree;
void logs() { log.fine(''); }
class Cmd extends Command { void run() { tree.grow(); } }
`,
    });
    expect(calls(graph, 'logs')).toEqual(['fine']);
    expect(calls(graph, 'run')).toEqual(['grow']);
  });
});
