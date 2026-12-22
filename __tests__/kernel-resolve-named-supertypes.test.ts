/**
 * The supertypes a type's declarations name, asked by the type's name (dartSupertypesOf with dartHeadOf,
 * swiftDeclOf with swiftHeadOf, objcSupertypesOf, scalaSupertypesOf), in the native kernel
 * (codegraph-kernel/src/resolve/named_supertypes.rs), answer for answer, through the debug step
 * `namedSupertypes` (docs/design/kernel-resolution.md).
 *
 * - Every row of the Dart, Scala, Swift and Objective-C tables, as written models, through the reference and the port.
 * - Written models of the quirks: two declarations of one name in two files, a function of the name, a Scala module and
 *   a namespace, another language's node of the name, a name no node has, a file the model does not hold, the 41st and
 *   42nd line of a Dart head and the 13th and 14th of a Scala one, CRLF with and without getFileLines, and written rows
 *   with a lone surrogate, through the frame steps.
 * - Generated projects (scripts/resolve-named-supertypes-lib.mjs): Dart and Scala with LF, 100 each with CRLF and 100
 *   each with no getFileLines, sizes 5 to 40, seed 15; Swift and Objective-C with the same populations, seed 17. Every
 *   declaration's head and every name's supertypes are compared, and the answers that hold a name are counted.
 * - 100,000 generated heads per leaf step, with odd units (seed 16 for Dart and Scala, seed 18 for Swift and Objective-C).
 * - The time of every name of a 5,000-declaration project, in the port.
 * - The growth of the port on the four languages' shapes, to 128,000 lines, under the fail-fast rule (see the growth block).
 *
 * The reference is name-matcher.ts itself, cut out by name and transpiled. Skipped when no kernel is built (the
 * prebuilt kernel is missing and CODEGRAPH_KERNEL_PATH is unset); the skip does not read CODEGRAPH_KERNEL_EXPECT.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  compareCalls, dartProject, declaredProjectCalls, kernelCalls, firstLinesDiff, growthCase, INHERITED, kernelFrame, kernelLines, kernelTime, leafQuestions, leafSwiftOrObjc,
  loadReference, objcProject, oneDecl, projectCalls, refCalls, refLines, refObjcLines, refSwiftLines, rng, scalaProject, swiftProject,
  // @ts-expect-error: an ES module script without types.
} from '../scripts/resolve-named-supertypes-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

// CODEGRAPH_NAMED_SUPERTYPES_REFERENCE names another copy of the source, with one piece of the reference
// broken on purpose, to check that this file notices the break.
const REFERENCE_SOURCE = process.env.CODEGRAPH_NAMED_SUPERTYPES_REFERENCE ?? path.join(REPO, 'src', 'resolution', 'name-matcher.ts');
const R = loadReference(REFERENCE_SOURCE);

type Json = Record<string, unknown>;

const kernel = () => getKernel()!;

/** The reference and the port agree on every call of a model (the calls are the given ones). */
function same(model: Json, calls: unknown[], label: string): number {
  return compareCalls(R, kernel(), model, calls, label);
}

/** The reference's answers, for a test that checks them against a written expectation. */
function want(model: Json, calls: unknown[]): unknown[] {
  return refCalls(R, model, calls);
}

/** A node as the data model writes it. */
function node(id: string, kind: string, name: string, language: string, file: string, startLine: number, endLine: number): Json {
  return { id, kind, name, qualifiedName: name, filePath: file, language, startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0 };
}

/** Dart's table: the text, the supertypes, and whether the head is an extension. */
const DART_ROWS: Array<[string, string[], boolean]> = [
  ['class A extends B with C, D implements E {', ['B', 'C', 'D', 'E'], false],
  ['class A<T extends Comparable<T>> extends B<T> {', ['B'], false],
  ['class A<T> extends B<Map<String, List<int>>> with C {', ['B', 'C'], false],
  ['mixin M on Base, Other {', ['Base', 'Other'], false],
  ['extension StringX on String {', ['String'], true],
  ['extension type Id(int value) implements Object {', ['Object'], false],
  ['class A = B with C;', ['B', 'C'], false],
  ['enum Color implements Comparable<Color> { red, green }', ['Comparable'], false],
  ['abstract class Shape { }', [], false],
  ['class A /* extends X */ extends B { // with C', ['B'], false],
  ['class A // note /* open\n  extends B */ with C {', [], false],
  ['class A extends B on C {', ['B', 'C'], false],
  ['class Button extends Widget {', ['Widget'], false],
  ['class A extends $B with C$D {', ['$B', 'C$D'], false],
  ['typedef F = void Function();', ['void', 'Function'], false],
  ['class A<T extends B {', [], false],
  ['class A> extends B {', ['B'], false],
  ['class A extends 9abc {', ['abc'], false],
];

/** Scala's table: the text, the type's name, and the answer. */
const SCALA_ROWS: Array<[string, string, string[]]> = [
  ['class Foo extends Bar with Baz {', 'Foo', ['Bar', 'Baz']],
  ['class Foo[T](x: Int) extends Bar[T](x) with Baz {', 'Foo', ['Bar', 'Baz']],
  ['object Foo extends a.b.Bar {', 'Foo', ['Bar']],
  ['case class Foo(x: Int) derives Eq', 'Foo', []],
  ['enum Color extends Foo derives Eq:', 'Color', ['Foo', 'Eq']],
  ['class Foo extends Foo.Inner {', 'Foo', ['Inner']],
  ['class Foo extends pkg.Foo {', 'Foo', []],
  ['trait T extends A.', 'T', ['']],
  ['class Foo = Bar extends Baz', 'Foo', []],
  ['class Foo extends A\r with B extends C {', 'Foo', ['C']],
  ['class Foo extends Bar(1, 2) with Baz[Int] { def x = 1 }', 'Foo', ['Bar', 'Baz']],
  ['class Foo\n  extends Bar\n  with Baz {', 'Foo', ['Bar', 'Baz']],
  ['class Foo extendsX Bar', 'Foo', []],
  ['class Foo extends 9a.b', 'Foo', ['b']],
];

describe.skipIf(!kernelBuilt)('Supertypes asked by a type name, in the native kernel', () => {
  it('every row of the Dart table, as a written model', () => {
    for (const [text, supers, extension] of DART_ROWS) {
      const model = oneDecl('dart', 'T', text) as Json;
      const calls = [['dartHead', 'd'], ['dartSupers', 'T']];
      expect(same(model, calls, `dart row ${JSON.stringify(text)}`)).toBe(2);
      // The table is checked against the reference: a row that disagrees with it is a wrong row.
      expect(want(model, calls), `reference on ${JSON.stringify(text)}`).toEqual([{ supers, extension }, supers]);
    }
  });

  it('every row of the Scala table, as a written model', () => {
    for (const [text, name, answer] of SCALA_ROWS) {
      const model = oneDecl('scala', name, text) as Json;
      const calls = [['scalaSupers', name]];
      expect(same(model, calls, `scala row ${JSON.stringify(text)}`)).toBe(1);
      expect(want(model, calls), `reference on ${JSON.stringify(text)}`).toEqual([answer]);
    }
  });

  it('two declarations of one name in two files: both heads, in the context order, repeats kept', () => {
    const model: Json = {
      nodes: [node('a', 'class', 'A', 'dart', 'a.dart', 1, 1), node('b', 'class', 'A', 'dart', 'b.dart', 1, 1)],
      files: { 'a.dart': 'class A extends B {}\n', 'b.dart': 'class A extends B with C {}\n' },
    };
    const calls = [['dartSupers', 'A'], ['dartHead', 'a'], ['dartHead', 'b']];
    same(model, calls, 'two files');
    expect(want(model, calls)[0]).toEqual(['B', 'B', 'C']);
  });

  it('a Dart node of the name whose kind is a function is no type', () => {
    const model: Json = {
      nodes: [node('f', 'function', 'A', 'dart', 'a.dart', 1, 1), node('c', 'class', 'A', 'dart', 'a.dart', 2, 2)],
      files: { 'a.dart': 'class A extends Z {}\nclass A extends Y {}\n' },
    };
    const calls = [['dartSupers', 'A']];
    same(model, calls, 'function kind');
    expect(want(model, calls)).toEqual([['Y']]);
  });

  it('a Scala module and a namespace are types', () => {
    const model: Json = {
      nodes: [node('m', 'module', 'A', 'scala', 'a.scala', 1, 1), node('n', 'namespace', 'A', 'scala', 'b.scala', 1, 1)],
      files: { 'a.scala': 'object A extends B {}\n', 'b.scala': 'namespace A extends C {\n' },
    };
    const calls = [['scalaSupers', 'A']];
    same(model, calls, 'module and namespace');
    expect(want(model, calls)).toEqual([['B', 'C']]);
  });

  it('a node of the name in another language is no supertype of this one', () => {
    const model: Json = {
      nodes: [node('s', 'class', 'A', 'scala', 'a.scala', 1, 1), node('d', 'class', 'A', 'dart', 'a.dart', 1, 1)],
      files: { 'a.scala': 'class A extends X {}\n', 'a.dart': 'class A extends Y {}\n' },
    };
    const calls = [['dartSupers', 'A'], ['scalaSupers', 'A']];
    same(model, calls, 'another language');
    expect(want(model, calls)).toEqual([['Y'], ['X']]);
  });

  it('a name no node has, and a file the model does not hold', () => {
    const model: Json = {
      nodes: [node('g', 'class', 'A', 'dart', 'ghost.dart', 1, 3)],
      files: {},
    };
    const calls = [['dartSupers', 'Nowhere'], ['scalaSupers', 'Nowhere'], ['dartHead', 'g'], ['dartSupers', 'A']];
    same(model, calls, 'no node, no file');
    expect(want(model, calls)).toEqual([[], [], { supers: [], extension: false }, []]);
  });

  it('a Dart clause on line 41 is read, and one on line 42 is not', () => {
    const lines = (clauseAt: number, clause: string) => Array.from({ length: 45 }, (_, i) => (i === 0 ? 'class A' : i === clauseAt - 1 ? clause : '  '));
    const read: Json = oneDecl('dart', 'A', lines(41, '  extends B {').join('\n'), { endLine: 45 }) as Json;
    const unread: Json = oneDecl('dart', 'A', lines(42, '  extends C {').join('\n'), { endLine: 45 }) as Json;
    const calls = [['dartHead', 'd'], ['dartSupers', 'A']];
    same(read, calls, 'line 41');
    same(unread, calls, 'line 42');
    expect(want(read, calls)).toEqual([{ supers: ['B'], extension: false }, ['B']]);
    expect(want(unread, calls)).toEqual([{ supers: [], extension: false }, []]);
  });

  it('a Scala clause on line 13 is read, and one on line 14 is not', () => {
    const lines = (clauseAt: number, clause: string) => Array.from({ length: 20 }, (_, i) => (i === 0 ? 'class A' : i === clauseAt - 1 ? clause : '  '));
    const read: Json = oneDecl('scala', 'A', lines(13, '  extends B {').join('\n'), { endLine: 20 }) as Json;
    const unread: Json = oneDecl('scala', 'A', lines(14, '  extends C {').join('\n'), { endLine: 20 }) as Json;
    const calls = [['scalaSupers', 'A']];
    same(read, calls, 'line 13');
    same(unread, calls, 'line 14');
    expect(want(read, calls)).toEqual([['B']]);
    expect(want(unread, calls)).toEqual([[]]);
  });

  it('CRLF texts, with and without getFileLines', () => {
    const dart = 'class A extends B\r\n  with C {\r\n}\r\n';
    const scala = 'class Foo extends Bar\r\n  with Baz {\r\n}\r\n';
    for (const lacks of [false, true]) {
      const d: Json = oneDecl('dart', 'A', dart, { endLine: 3 }) as Json;
      const s: Json = oneDecl('scala', 'Foo', scala, { endLine: 3 }) as Json;
      if (lacks) {
        d.lacks = ['getFileLines'];
        s.lacks = ['getFileLines'];
      }
      same(d, [['dartHead', 'd'], ['dartSupers', 'A']], `dart CRLF, lacks ${lacks}`);
      same(s, [['scalaSupers', 'Foo']], `scala CRLF, lacks ${lacks}`);
      expect(want(d, [['dartSupers', 'A']])).toEqual([['B', 'C']]);
      expect(want(s, [['scalaSupers', 'Foo']])).toEqual([['Bar', 'Baz']]);
    }
  });

  it('two written rows per language with a lone surrogate, through the frame steps', () => {
    // Inside a name, and between two tokens. The text form cannot carry a lone surrogate; the frame can.
    const dart: Array<[string, { supers: string[]; extension: boolean }]> = [
      ['class A\uD800B extends C {', { supers: ['C'], extension: false }],
      ['extension\uD800type StringX on String {', { supers: ['String'], extension: true }],
    ];
    for (const [text, answer] of dart) {
      const questions = [{ start: 1, end: 6, lines: text.split('\n') }];
      expect(kernelLines(kernel(), questions, false), `dart row ${JSON.stringify(text)}`).toEqual([answer]);
      expect(refLines(R, questions, false), `reference on ${JSON.stringify(text)}`).toEqual([answer]);
    }
    const scala: Array<[string, string, string[]]> = [
      ['class Foo extends Ba\uD800r with Baz {', 'Foo', ['Ba', 'r', 'Baz']],
      ['class Foo extends Bar\uD800 with Baz {', 'Foo', ['Bar', 'Baz']],
    ];
    for (const [text, name, answer] of scala) {
      const questions = [{ name, start: 1, end: 6, lines: text.split('\n') }];
      expect(kernelLines(kernel(), questions, true), `scala row ${JSON.stringify(text)}`).toEqual([answer]);
      expect(refLines(R, questions, true), `reference on ${JSON.stringify(text)}`).toEqual([answer]);
    }
  });

  for (const [label, lang] of [['Dart', 'dart'], ['Scala', 'scala']] as const) {
    it(`100,000 generated ${label} heads through the frame step, seed 16, with lone surrogates, NULs, U+2028 and lone CRs`, () => {
      const scala = lang === 'scala';
      const questions = leafQuestions(rng(16), 100000, lang);
      const want = refLines(R, questions, scala);
      const got = kernelLines(kernel(), questions, scala);
      const i = firstLinesDiff(want, got);
      expect(i, i < 0 ? '' : `question ${i} ${JSON.stringify(questions[i])}: reference ${JSON.stringify(want[i])}, port ${JSON.stringify(got[i])}`).toBe(-1);
      // The tight half (even questions) holds a name in over a fifth of its answers, or the generator is too loose.
      const holds = (a: unknown) => (Array.isArray(a) ? a.length > 0 : (a as { supers: unknown[] }).supers.length > 0);
      const tight = want.filter((_, i) => i % 2 === 0);
      const loose = want.filter((_, i) => i % 2 === 1);
      const tightHeld = tight.filter(holds).length;
      const looseHeld = loose.filter(holds).length;
      process.stdout.write(
        `${label} leaf step: ${questions.length} heads compared; tight half ${tightHeld} of ${tight.length} (${((100 * tightHeld) / tight.length).toFixed(1)}%) hold a name; loose half ${looseHeld} of ${loose.length} (${((100 * looseHeld) / loose.length).toFixed(1)}%) hold a name\n`,
      );
      expect(tightHeld / tight.length).toBeGreaterThan(0.2);
      expect(questions.length).toBe(100000);
    }, 900000);
  }

  it('generated Dart and Scala projects: every head, every name, and the answers that hold a name', () => {
    const sweeps: Array<{ label: string; make: typeof dartProject; count: number; opts: Json; lang: 'dart' | 'scala' }> = [
      { label: 'Dart LF', make: dartProject, count: 300, opts: {}, lang: 'dart' },
      { label: 'Dart CRLF', make: dartProject, count: 100, opts: { crlf: true }, lang: 'dart' },
      { label: 'Dart without getFileLines', make: dartProject, count: 100, opts: { noGetFileLines: true }, lang: 'dart' },
      { label: 'Scala LF', make: scalaProject, count: 300, opts: {}, lang: 'scala' },
      { label: 'Scala CRLF', make: scalaProject, count: 100, opts: { crlf: true }, lang: 'scala' },
      { label: 'Scala without getFileLines', make: scalaProject, count: 100, opts: { noGetFileLines: true }, lang: 'scala' },
    ];
    const tally: Record<string, { calls: number; answers: number; held: number }> = { dart: { calls: 0, answers: 0, held: 0 }, scala: { calls: 0, answers: 0, held: 0 } };
    for (const sweep of sweeps) {
      const rand = rng(15);
      for (let p = 0; p < sweep.count; p++) {
        const size = 5 + Math.floor(rand() * 36);
        const project = sweep.make(rand, size, sweep.opts);
        const calls = projectCalls(project);
        tally[sweep.lang].calls += same(project.model, calls, `${sweep.label} project ${p} of size ${size}`);
        // The answers that a name of the project holds: the supertype lists of the project's own names.
        const answers = refCalls(R, project.model, calls) as unknown[];
        calls.forEach((call: unknown, i: number) => {
          const c = call as string[];
          if (c[0] !== sweep.lang + 'Supers' || project.absent.includes(c[1]!)) return;
          tally[sweep.lang].answers++;
          if ((answers[i] as unknown[]).length > 0) tally[sweep.lang].held++;
        });
      }
    }
    for (const lang of ['dart', 'scala'] as const) {
      const t = tally[lang];
      process.stdout.write(`${lang}: ${t.calls} calls compared; ${t.held} of ${t.answers} name answers held at least one name\n`);
      expect(t.calls).toBeGreaterThan(10000);
      // The generator is too loose if fewer than a fifth of the answers hold a name.
      expect(t.held / t.answers).toBeGreaterThan(0.2);
    }
  }, 900000);

  it('dartSupertypesOf and scalaSupertypesOf for every name of a 5,000-declaration project, in the port, under 5 seconds', () => {
    const rand = rng(15);
    for (const [label, make, call] of [
      ['Dart', dartProject, 'dartSupers'],
      ['Scala', scalaProject, 'scalaSupers'],
    ] as const) {
      const project = make(rand, 5000, {});
      const calls = project.names.map((n: string) => [call, n]);
      const ms = kernelTime(kernel(), project.model, calls);
      process.stdout.write(`time:namedSupertypes ${label}: ${calls.length} names of ${project.declarations} declarations, ${ms.toFixed(1)} ms\n`);
      expect(ms).toBeLessThan(5000);
    }
  }, 300000);
  it('every row of the Swift head table, through the reference and the port', () => {
    const rows: Array<[string, string[], boolean, number?]> = [
      ['class Foo: Bar, Baz {', ['Bar', 'Baz'], false],
      ['@objc(ChartViewBase) open class ChartViewBase<T>: NSUIView, ChartDataProvider where T: Equatable {', ['NSUIView', 'ChartDataProvider'], false],
      ['extension Array: MyProto where Element: Equatable {', ['MyProto'], true],
      ['extension Foo {', [], true],
      ['struct S: Codable, Hashable', ['Codable', 'Hashable'], false],
      ['protocol P: AnyObject {', ['AnyObject'], false],
      ['enum E: String, CaseIterable {', ['String', 'CaseIterable'], false],
      ['actor A: B {', ['B'], false],
      ['class Foo : Bar {', ['Bar'], false],
      ['final class Foo.Bar: Baz {', ['Baz'], false],
      ['class Foo: Swift.Error {', ['Error'], false],
      ['class Foo: Bar<Int>, Baz {', ['Bar', 'Baz'], false],
      ['class Foo: Bar? {', [], false],
      ['class Foo {', [], false],
      ['classFoo: Bar', [], false],
      ['// class X: Y\nstruct S: T {', ['T'], false],
      ['class /* c */ Foo: Bar {', ['Bar'], false],
      ['class Foo: Bar where Bar: Baz, Qux', ['Bar'], false],
      ['class Foo:Bar,Baz', ['Bar', 'Baz'], false],
      ['class Foo: 9Bar', ['Bar'], false],
      ['class Foo:\n  Bar {', ['Bar'], false],
      ['class Foo:\n  Bar {', [], false, 1],
      ['class Foo: Bar, whereabouts {', ['Bar', 'whereabouts'], false],
    ];
    for (const [text, supers, extension, end] of rows) {
      const model = oneDecl('swift', 'Foo', text, end === undefined ? {} : { endLine: end }) as Json;
      const calls = [['swiftHead', 'd']];
      expect(same(model, calls, `swift row ${JSON.stringify(text)}`)).toBe(1);
      expect(want(model, calls), `reference on ${JSON.stringify(text)}`).toEqual([{ supers, extension }]);
    }
  });

  it('every row of the Swift declaration table and the Objective-C table, through the reference and the port', () => {
    const none: Json = { nodes: [], files: {} };
    const swiftRows: Array<[Json, string, unknown]> = [
      [none, 'Array', { supers: ['RandomAccessCollection', 'MutableCollection', 'RangeReplaceableCollection'], projectType: false }],
      [none, 'UIButton', { supers: ['UIControl'], projectType: false }],
      [
        { nodes: [node('a', 'class', 'Foo', 'swift', 'a.swift', 1, 1), node('b', 'class', 'Foo', 'swift', 'b.swift', 1, 1)], files: { 'a.swift': 'class Foo: Bar {\n', 'b.swift': 'extension Foo: Baz {\n' } },
        'Foo', { supers: ['Bar', 'Baz'], projectType: true },
      ],
      [{ nodes: [node('s', 'class', 'Sequence', 'swift', 's.swift', 1, 1)], files: { 's.swift': 'extension Sequence {\n' } }, 'Sequence', { supers: [], projectType: false }],
      [{ nodes: [node('s', 'class', 'String', 'swift', 's.swift', 1, 1)], files: { 's.swift': 'extension String: MyProto {\n' } }, 'String', { supers: ['StringProtocol', 'RangeReplaceableCollection', 'MyProto'], projectType: false }],
      [{ nodes: [node('p', 'interface', 'Foo', 'swift', 'p.swift', 1, 1)], files: { 'p.swift': 'protocol Foo: Bar {\n' } }, 'Foo', { supers: ['Bar'], projectType: true }],
      [{ nodes: [node('f', 'function', 'Foo', 'swift', 'f.swift', 1, 1)], files: { 'f.swift': 'class Foo: Bar {\n' } }, 'Foo', { supers: [], projectType: false }],
      [none, 'constructor', 'notAnswered'],
      [none, 'toString', 'notAnswered'],
    ];
    for (const [model, name, answer] of swiftRows) {
      const calls = [['swiftDecl', name]];
      expect(same(model, calls, `swift decl ${name}`)).toBe(1);
      expect(want(model, calls), `reference on swift decl ${name}`).toEqual([answer]);
    }
    const objcRows: Array<[Json, string, unknown]> = [
      [oneDecl('objc', 'Foo', '@interface Foo : NSObject\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'Foo', ['NSObject']],
      [
        { nodes: [node('a', 'class', 'Foo', 'objc', 'a.h', 1, 2), node('b', 'class', 'Foo', 'objc', 'b.h', 1, 2)], files: { 'a.h': '@interface Foo : Bar\n@end\n', 'b.h': '@interface Foo : Bar\n@end\n' } },
        'Foo', ['Bar'],
      ],
      [
        { nodes: [node('a', 'class', 'Foo', 'objc', 'a.h', 1, 2), node('b', 'class', 'Foo', 'objc', 'b.h', 1, 2)], files: { 'a.h': '@interface Foo : Bar\n@end\n', 'b.h': '@interface Foo : Baz\n@end\n' } },
        'Foo', ['Bar', 'Baz'],
      ],
      [oneDecl('objc', 'Foo', '@interface Foo (Cat)\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'Foo', []],
      [oneDecl('objc', 'Foo', 'NS_SWIFT_NAME(X)\n@interface Foo : Bar\n@end\n', { kind: 'class', file: 'a.h', endLine: 3 }) as Json, 'Foo', ['Bar']],
      [oneDecl('objc', 'UIView', '@interface UIView (WebCache)\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'UIView', ['UIResponder']],
      [oneDecl('objc', 'UIView', '@interface UIView : MyBase\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'UIView', ['MyBase']],
      [oneDecl('objc', 'Foo', '@interface Foo:Bar\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'Foo', ['Bar']],
      [oneDecl('objc', 'Foo', '@interface Foo : Bar <Proto>\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'Foo', ['Bar']],
      [oneDecl('objc', 'Foo', '@interface X (C) @interface Foo : Bar\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'Foo', ['Bar']],
      [oneDecl('objc', 'Foo', '@interface Foo : Bar\n@end\n', { kind: 'interface', file: 'a.h' }) as Json, 'Foo', []],
      [oneDecl('objc', 'toString', '@interface toString : Bar\n', { kind: 'class', file: 'a.h' }) as Json, 'toString', ['Bar']],
      [{ ...(oneDecl('objc', 'Foo', '@interface Foo : Bar\r\n@end\r\n', { kind: 'class', file: 'a.h' }) as Json), lacks: ['getFileLines'] }, 'Foo', ['Bar']],
      [oneDecl('objc', 'Foo', '@interface Foo (Cat)\n@interface Foo : Bar\n@end\n', { kind: 'class', file: 'a.h' }) as Json, 'Foo', []],
      [none, 'constructor', 'notAnswered'],
    ];
    for (const [model, name, answer] of objcRows) {
      const calls = [['objcSupers', name]];
      expect(same(model, calls, `objc row ${name}`)).toBe(1);
      const got = want(model, calls)[0];
      expect(got, `reference on objc ${name} ${JSON.stringify(model.files ?? {})}`).toEqual(answer);
    }
  });

  it('the Swift and Objective-C leaf steps: the frame form of a head and of a superclass, odd units included', () => {
    const questions = [
      { start: 1, end: 2, lines: ['class A\uD800: B'] },
      { start: 1, end: 2, lines: ['@interface A : B\uD800'] },
    ];
    expect(kernelFrame(kernel(), 'swiftHeadLines', questions.slice(0, 1))).toEqual(refSwiftLines(R, questions.slice(0, 1)));
    expect(kernelFrame(kernel(), 'objcSuperLines', questions.slice(1))).toEqual(refObjcLines(R, questions.slice(1)));
  });

  for (const [label, make, lang] of [['Swift', swiftProject, 'swift'], ['Objective-C', objcProject, 'objc']] as const) {
    it(`generated ${label} projects, seed 17: every head, every name, the hold rates`, () => {
      const rates = { calls: 0, held: 0, answers: 0 };
      const populations: Array<[string, number, Json]> = [
        ['LF', 300, {}],
        ['CRLF', 100, { crlf: true }],
        ['without getFileLines', 100, { noGetFileLines: true }],
      ];
      const seeded = rng(17);
      for (const [population, count, opts] of populations) {
        for (let p = 0; p < count; p++) {
          const size = 5 + Math.floor(seeded() * 36);
          const project = make(seeded, size, opts);
          const calls = declaredProjectCalls(project);
          rates.calls += same(project.model, calls, `${label} ${population} project ${p} of size ${size}`);
          const answers = refCalls(R, project.model, calls) as unknown[];
          calls.forEach((call: unknown, i: number) => {
            const c = call as string[];
            if (c[0] !== (lang === 'swift' ? 'swiftDecl' : 'objcSupers')) return;
            if (project.absent.includes(c[1]!) || INHERITED.includes(c[1]!)) return;
            rates.answers++;
            const a = answers[i];
            const supers = Array.isArray(a) ? a : (a as { supers: unknown[] }).supers;
            if (Array.isArray(supers) && supers.length > 0) rates.held++;
          });
        }
      }
      process.stdout.write(`${label} projects: ${rates.calls} calls compared; ${rates.held} of ${rates.answers} name answers hold a name\n`);
      expect(rates.held / rates.answers).toBeGreaterThan(0.2);
    }, 900000);
  }

  for (const [label, lang, step] of [['Swift', 'swift', 'swiftHeadLines'], ['Objective-C', 'objc', 'objcSuperLines']] as const) {
    it(`100,000 generated ${label} leaf questions through the frame step, seed 18, with odd units`, () => {
      const questions = leafSwiftOrObjc(rng(18), 100000, lang);
      const want = lang === 'swift' ? refSwiftLines(R, questions) : refObjcLines(R, questions);
      const got = kernelFrame(kernel(), step, questions);
      const i = firstLinesDiff(want, got);
      expect(i, i < 0 ? '' : `question ${i} ${JSON.stringify(questions[i])}: reference ${JSON.stringify(want[i])}, port ${JSON.stringify(got[i])}`).toBe(-1);
      const holds = (a: unknown) => (lang === 'swift' ? (a as { supers: unknown[] }).supers.length > 0 : a !== null);
      const tight = want.filter((_, k) => k % 2 === 0);
      const loose = want.filter((_, k) => k % 2 === 1);
      const tightHeld = tight.filter(holds).length;
      const looseHeld = loose.filter(holds).length;
      process.stdout.write(
        `${label} leaf step: ${questions.length} questions compared; tight half ${tightHeld} of ${tight.length} (${((100 * tightHeld) / tight.length).toFixed(1)}%) hold a name; loose half ${looseHeld} of ${loose.length} (${((100 * looseHeld) / loose.length).toFixed(1)}%) hold a name\n`,
      );
      expect(tightHeld / tight.length).toBeGreaterThan(0.2);
    }, 900000);
  }

  for (const [label, make, call] of [['Swift', swiftProject, 'swiftDecl'], ['Objective-C', objcProject, 'objcSupers']] as const) {
    it(`${label}: every name of a 5,000-declaration project, in the port, under 5 seconds`, () => {
      const project = make(rng(17), 5000, {});
      const calls = project.names.map((n: string) => [call, n]);
      const ms = kernelTime(kernel(), project.model, calls);
      process.stdout.write(`time:namedSupertypes ${label} ${call}: ${calls.length} names of ${project.declarations} declarations, ${ms.toFixed(1)} ms\n`);
      expect(ms).toBeLessThan(5000);
    }, 300000);
  }
});

/**
 * Growth of the port on the four languages' shapes (one-line declarations of different names; one name in n
 * files). Each size is the least of three readings of the port's own time. The ratios are judged off Windows
 * only: there a reading follows the memory a call touches, so a ratio between two sizes misreads. Every size
 * is held to the three-second bound on every platform.
 *
 * Sizes run to 128,000 and a step is held under 8 (four times the size takes at most eight times as long: the
 * regression gate's own rule). A per-call read of the whole file is quadratic in the file's lines; at 8,000
 * lines the Dart, Swift and Scala reads still stay under 10, and on Scala's head reader the growth is slower
 * still, so the read shows by the bound only at 128,000. The intended port's steps are 3.9 to 4.8 at every size
 * up to 128,000 (measured under the strict ticket).
 *
 * Fail fast: the sizes are measured in increasing order, and the first size whose least reading is over the
 * three-second bound fails the test at once, with no larger size measured. A step at or over the bound is measured
 * again (up to six times) only when its larger size took under one second; above that, the reading is not noise.
 */
describe.skipIf(!kernelBuilt)('Growth of the port, the supertype readers of the four languages', () => {
  const SIZES = [500, 2000, 8000, 32000, 128000];
  const BOUND = 8;
  const LANGS = ['dart', 'scala', 'swift', 'objc'] as const;
  const SHAPES = ['one', 'same'] as const;
  /** The least of three readings of the port on the case of `lang`, `shape`, `n`. */
  const least = (lang: string, shape: string, n: number): number => {
    const { model, calls } = growthCase(lang, shape, n) as { model: Json; calls: unknown[] };
    return Math.min(...[0, 1, 2].map(() => kernelTime(kernel(), model, calls)));
  };
  for (const lang of LANGS) {
    for (const shape of SHAPES) {
      it(`${lang} ${shape}: each step under eight times, every size under three seconds (fails at once on the first over)`, () => {
        let prev: number | null = null;
        const readings: string[] = [];
        for (let k = 0; k < SIZES.length; k++) {
          const n = SIZES[k]!;
          const ms = least(lang, shape, n);
          readings.push(`${n} ${ms.toFixed(2)} ms`);
          expect(ms, `${lang} ${shape} at ${n}`).toBeLessThan(3000);
          if (prev !== null && process.platform !== 'win32') {
            let ratio = ms / prev;
            // Measured again only when the larger size took under one second: above that, the reading is not noise.
            for (let again = 0; ratio >= BOUND && ms < 1000 && again < 6; again++) {
              ratio = least(lang, shape, n) / least(lang, shape, SIZES[k - 1]!);
            }
            expect(ratio, `${lang} ${shape} step ${SIZES[k - 1]} -> ${n}`).toBeLessThan(BOUND);
          }
          prev = ms;
        }
        process.stdout.write(`growth ${lang} ${shape}: ${readings.join(', ')}\n`);
      }, 900000);
    }
  }
});

/**
 * The constant sets, and the witnesses that the reference's own breaks showed. Every entry of each set is compared
 * with the port: the keys are the union of the reference under test's keys and the port's own key lists (the test-only
 * calls objcSystemKeys and swiftStdKeys), and the Dart kinds are the engine's node kinds plus mixin and extension, asked
 * through dartTypeKind. A dropped or changed entry fails on the port comparison. The witnesses' expected answers are the
 * reference's (checked against it).
 */
describe.skipIf(!kernelBuilt)('The constant sets, and the witnesses of the breaks the reference showed', () => {
  const EMPTY: Json = { nodes: [], files: {} };
  // The engine's node kinds: the Dart kinds are compared over them, with mixin and extension, whatever the reference says.
  const ENGINE_KINDS = [
    'file', 'module', 'class', 'struct', 'interface', 'trait', 'protocol', 'function', 'method', 'property', 'field', 'variable',
    'constant', 'enum', 'enum_member', 'type_alias', 'namespace', 'parameter', 'import', 'export', 'route', 'component', 'union',
  ];

  it('OBJC_SYSTEM_SUPERS: every entry (the reference\'s keys and the port\'s), the port against the reference', () => {
    const portKeys = kernelCalls(kernel(), EMPTY, [['objcSystemKeys']])[0] as string[];
    const keys = [...new Set([...Object.keys(R.OBJC_SYSTEM_SUPERS), ...portKeys])];
    expect(same(EMPTY, keys.map((k) => ['objcSupers', k]), 'every entry of OBJC_SYSTEM_SUPERS')).toBe(keys.length);
  });

  it('SWIFT_STD_SUPERS: every entry (the reference\'s keys and the port\'s), the port against the reference', () => {
    const portKeys = kernelCalls(kernel(), EMPTY, [['swiftStdKeys']])[0] as string[];
    const keys = [...new Set([...Object.keys(R.SWIFT_STD_SUPERS), ...portKeys])];
    expect(same(EMPTY, keys.map((k) => ['swiftDecl', k]), 'every entry of SWIFT_STD_SUPERS')).toBe(keys.length);
  });

  it('DART_TYPE_KINDS: every kind of the engine and of the reference, mixin and extension included, the port against the reference', () => {
    const kinds = [...new Set([...R.DART_TYPE_KINDS, ...ENGINE_KINDS, 'mixin', 'extension'])];
    expect(same(EMPTY, kinds.map((k) => ['dartTypeKind', k]), 'every kind of DART_TYPE_KINDS')).toBe(kinds.length);
  });

  it('swiftHeadOf: empty block comments in a head, as the reference reads them', () => {
    const rows: Array<[string, string[]]> = [
      ['class A:/**/B/**/', ['B']],
      ['class A:/**/B', ['B']],
      ['class A/**/:/**/B/**/ {', ['B']],
      ['struct S:/**/Codable/**/, Hashable', ['Codable', 'Hashable']],
      ['enum E:/**//**/String', ['String']],
    ];
    for (const [text, supers] of rows) {
      const model = oneDecl('swift', 'A', text) as Json;
      const calls = [['swiftHead', 'd']];
      expect(same(model, calls, `swift head ${JSON.stringify(text)}`)).toBe(1);
      expect(want(model, calls), `reference on ${JSON.stringify(text)}`).toEqual([{ supers, extension: false }]);
    }
  });

  it('dartHeadOf: an empty block comment at a line\'s end, and an empty line comment before a line end', () => {
    const cases: Array<[string, string, number | undefined, { supers: string[]; extension: boolean }, string[]]> = [
      ['/**/=\n*/x', 'T', 2, { supers: ['x'], extension: false }, ['x']],
      ['class A extends/**/B/**/', 'T', undefined, { supers: ['B'], extension: false }, ['B']],
      ['extension //\ntype A', 'T', 2, { supers: [], extension: false }, []],
    ];
    for (const [text, name, end, head, supers] of cases) {
      const model = oneDecl('dart', name, text, end === undefined ? {} : { endLine: end }) as Json;
      const calls = [['dartHead', 'd'], ['dartSupers', name]];
      expect(same(model, calls, `dart ${JSON.stringify(text)}`)).toBe(2);
      expect(want(model, calls), `reference on ${JSON.stringify(text)}`).toEqual([head, supers]);
    }
  });

  it('scalaSupertypesOf: one name asked twice on one context', () => {
    const model: Json = {
      nodes: [{ id: 'd', kind: 'class', name: 'Bar', qualifiedName: 'Bar', filePath: 'a.scala', language: 'scala', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0 }],
      files: { 'a.scala': 'class Bar extends Base\n' },
    };
    const calls = [['scalaSupers', 'Bar'], ['scalaSupers', 'Bar']];
    expect(same(model, calls, 'scalaSupers twice')).toBe(2);
    expect(want(model, calls)).toEqual([['Base'], ['Base']]);
  });

  it('the other memoised readers: dartSupertypesOf, swiftDeclOf, objcSupertypesOf, each asked twice on one context', () => {
    const dart = oneDecl('dart', 'Bar', 'class Bar extends Base\n') as Json;
    const swift = oneDecl('swift', 'Foo', 'class Foo: Base {\n') as Json;
    const objc = oneDecl('objc', 'Foo', '@interface Foo : Base\n@end\n', { kind: 'class', file: 'a.h' }) as Json;
    const cases: Array<[Json, unknown[], unknown[]]> = [
      [dart, [['dartSupers', 'Bar'], ['dartSupers', 'Bar']], [['Base'], ['Base']]],
      [swift, [['swiftDecl', 'Foo'], ['swiftDecl', 'Foo']], [{ supers: ['Base'], projectType: true }, { supers: ['Base'], projectType: true }]],
      [objc, [['objcSupers', 'Foo'], ['objcSupers', 'Foo']], [['Base'], ['Base']]],
    ];
    for (const [model, calls, answer] of cases) {
      expect(same(model, calls, `twice ${JSON.stringify(calls[0])}`)).toBe(2);
      expect(want(model, calls)).toEqual(answer);
    }
  });
});
