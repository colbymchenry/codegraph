/**
 * The reader of Dart source that the types are read with
 * (src/resolution/dart/syntax.ts): what a file declares, and a body when a
 * call in it is asked about. What it can't read is left out and never stops
 * the rest.
 */
import { describe, expect, it } from 'vitest';
import { parseDartBody, parseDartFile, parseDartValue, type TypeSyn } from '../src/resolution/dart/syntax';

const type = (t: TypeSyn | null): string => !t ? '-'
  : t.k === 'name' ? (t.prefix ? `${t.prefix}.` : '') + t.name + (t.args.length > 0 ? `<${t.args.map(type).join(', ')}>` : '')
    : t.k === 'fn' ? `${type(t.ret)} Function(${t.params.map((p) => type(p.type)).join(', ')})`
      : `(${[...t.pos.map(type), ...t.named.map(([n, x]) => `${n}: ${type(x)}`)].join(', ')})`;

/** What each declaration of `src` is, a member as `Type.name`, with its type. */
function declared(src: string): string[] {
  const out: string[] = [];
  for (const d of parseDartFile(src).decls) {
    if (d.k === 'fn' || d.k === 'var') out.push(`${d.k} ${d.name}: ${type(d.k === 'fn' ? d.ret : d.type)}`);
    else if (d.k === 'alias') out.push(`alias ${d.name} = ${type(d.type)}`);
    else {
      out.push(`${d.k} ${d.name}${d.super ? ` extends ${type(d.super)}` : ''}${d.mixins.length > 0 ? ` with ${d.mixins.map(type).join(', ')}` : ''}${d.on.length > 0 ? ` on ${d.on.map(type).join(', ')}` : ''}`);
      for (const c of d.constants) out.push(`${d.name}.${c.name}`);
      for (const m of d.members) out.push(`${d.name}.${m.name || 'new'} ${m.k === 'fn' ? m.what : 'field'}${m.static ? ' static' : ''}: ${type(m.k === 'fn' ? m.ret : m.type)}`);
    }
  }
  return out;
}

describe('what a Dart file declares', () => {
  it('is read with its types, and without the code in it', () => {
    expect(declared(`
library app;
import 'a.dart' as a;
typedef Each<T> = void Function(T, {int at});
@immutable
abstract class Box<T extends Object> extends a.Base<List<T>> with Named, Sized implements Comparable<Box<T>> {
  const Box(this.value, {super.key}) : size = 1;
  factory Box.of(T t) = Small<T>;
  final T value; late final int size, depth;
  static Map<String, (int, {String name})>? kept = {'}': (1, name: ')')};
  T? get first => value; set first(T? v) { if (v != null) {} }
  Box<T> operator +(Box<T> o) => this;
  Future<void> open<R>(R Function(T)? f) async { f?.call(value); }
}
mixin Named on Object { String get name; }
enum Kind { a(1), b(2); const Kind(this.n); final int n; }
extension Words on String { int words() => 1; }
extension type Id(int raw) {}
int count = 0;
main() {}
`)).toEqual([
      'alias Each = void Function(T, int)',
      'class Box extends a.Base<List<T>> with Named, Sized',
      'Box.new constructor static: -', 'Box.of factory static: -', 'Box.value field: T', 'Box.size field: int', 'Box.depth field: int',
      'Box.kept field static: Map<String, (int, name: String)>', 'Box.first getter: T', 'Box.first setter: -', 'Box.+ operator: Box<T>', 'Box.open function: Future<void>',
      'mixin Named on Object', 'Named.name getter: String',
      'enum Kind', 'Kind.a', 'Kind.b', 'Kind.new constructor static: -', 'Kind.n field: int',
      'extension Words on String', 'Words.words function: int',
      'extension type Id', 'Id.new constructor static: -', 'Id.raw field: int',
      'var count: int', 'fn main: -',
    ]);
  });

  it('leaves out only what can\'t be read', () => {
    expect(declared('class A { void a() {} }\nclass B { int = ; void b() {} }\n%% what?;\nvoid c() {}\n')).toEqual(expect.arrayContaining(['class A', 'A.a function: void', 'fn c: void']));
    const deep = `${'List<'.repeat(20000)}int${'>'.repeat(20000)}`;
    expect(declared(`void a() {}\n${deep} b() => [];\nvoid c() {}\n`)).toEqual(expect.arrayContaining(['fn a: void', 'fn c: void']));
  });
});

describe('a Dart body', () => {
  it('that is nested past the stack is not read', () => {
    const list = `final x = ${'['.repeat(20000)}${']'.repeat(20000)};`;
    expect(parseDartValue(list, [10, list.length - 1])).toBeNull();
    const ifs = `{${'if (a) {'.repeat(20000)}${'}'.repeat(20000)}}`;
    expect(parseDartBody(ifs, [0, ifs.length])).toBeNull();
  });
});
