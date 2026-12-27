/**
 * The supertypes a class's own head names (the head-reading branches of `declaredSupertypes` in
 * src/resolution/name-matcher.ts) in the native kernel (codegraph-kernel/src/resolve/head_supertypes.rs),
 * held to the reference question for question, through `debugResolveLookup('headSupertypes' …)`,
 * `headNames` and `tsClassHead`.
 *
 * - Every row of the written tables (Pascal, Ruby, PHP, the TypeScript family, the inner names), through
 *   the reference AND the port, each against its written answer.
 * - The dispatcher: a Go class, the by-name languages, a file the context does not have, start lines
 *   0, 1, the last line, one and two past the file, an end line before the start.
 * - 20,000 generated heads for each of Pascal, Ruby, PHP and TypeScript (seed 14), each asked at three
 *   start lines and with three names; 5,000 of each with CRLF texts; 5,000 of each on a context without
 *   getFileLines; tsx, javascript and jsx on 2,000 heads each.
 * - The inner names on 200,000 generated texts, and tsClassHead on 200,000 generated heads.
 * - Speed: 20,000 questions on one file of 20,000 one-line classes, under 5 seconds in the port.
 *
 * The reference is name-matcher.ts's own functions, cut out of the source and evaluated
 * (scripts/resolve-head-supertypes-lib.mjs). Python and the Java family: the second block.
 * Skipped when no kernel is built.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import ts from 'typescript';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  BY_NAME,
  HEAD_LANGUAGES,
  clearLinesCache,
  crlf,
  headText,
  holdsName,
  kernelNames,
  kernelSupers,
  kernelTimeSupers,
  kernelTsHead,
  nameText,
  questionsFor,
  referenceFromSource,
  refNames,
  refSupers,
  refTsClassHead,
  rng,
  tsItem,
  unitList,
  // @ts-expect-error: an ES module script without types.
} from '../scripts/resolve-head-supertypes-lib.mjs';
import {
  headTextH2,
  kernelClassHeadText,
  kernelPyBaseList,
  refClassHeadText,
  refPythonBaseList,
  // @ts-expect-error: an ES module script without types.
} from '../scripts/resolve-head-supertypes-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

interface Question {
  language: string;
  name: string;
  text: string | null;
  startLine: number;
  endLine: number;
  hasGetFileLines: boolean;
}

// CODEGRAPH_HEAD_SUPERTYPES_REFERENCE names another copy of the source, with one piece of the reference
// broken on purpose, to check that this file notices the break.
const REFERENCE_SOURCE = process.env.CODEGRAPH_HEAD_SUPERTYPES_REFERENCE ?? path.join(REPO, 'src', 'resolution', 'name-matcher.ts');
const R = referenceFromSource(
  fs.readFileSync(REFERENCE_SOURCE, 'utf8'),
  ts,
  createRequire(__filename),
);

/** The written rows: a head text, its class name and the names it gives. */
const ROWS: Array<{ language: string; name: string; text: string; expect: string[] }> = [
  // Pascal
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class(TBase, IFoo)', expect: ['TBase', 'IFoo'] },
  { language: 'pascal', name: 'TFoo', text: 'TFoo = CLASS SEALED (TBase)', expect: ['TBase'] },
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class abstract(Unit1.TBase)', expect: ['TBase'] },
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class (TBase)', expect: ['TBase'] },
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class of TBar', expect: [] },
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class(TBase', expect: [] },
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class helper(TBase) for TBar', expect: [] },
  { language: 'pascal', name: 'TFoo', text: 'x = y; TFoo = class(TObject)', expect: ['TObject'] },
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class(object)', expect: [] },
  // Empty parentheses on the first `= class (` of the head: the reference's list is empty there, and it
  // does not go on to the second class's list two lines down.
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class()\nTB = class(TBase)', expect: [] },
  // A lone surrogate between the tokens of the parentheses.
  { language: 'pascal', name: 'TFoo', text: 'TFoo = class(TBase\ud800, IFoo)', expect: ['TBase', 'IFoo'] },
  // Ruby
  { language: 'ruby', name: 'Foo', text: 'class Foo < Bar', expect: ['Bar'] },
  { language: 'ruby', name: 'A::B', text: 'class A::B < C::D', expect: ['D'] },
  { language: 'ruby', name: 'Foo', text: 'class Foo<Bar', expect: ['Bar'] },
  { language: 'ruby', name: 'Foo', text: 'class Foo < ::Base', expect: ['Base'] },
  { language: 'ruby', name: 'Foo', text: 'class Foo < bar', expect: ['bar'] },
  { language: 'ruby', name: 'Foo', text: 'class Foo < Struct.new(:a)', expect: ['Struct'] },
  { language: 'ruby', name: 'Foo', text: 'class << self', expect: [] },
  { language: 'ruby', name: 'Foo', text: 'class Foo', expect: [] },
  { language: 'ruby', name: 'Foo', text: 'subclass Foo < Bar', expect: [] },
  { language: 'ruby', name: 'Foo', text: 'class << self; end; class Foo < Bar', expect: ['Bar'] },
  // PHP
  { language: 'php', name: 'Foo', text: 'class Foo extends Bar', expect: ['Bar'] },
  { language: 'php', name: 'Foo', text: 'class Foo extends \\App\\Base implements X', expect: ['Base'] },
  { language: 'php', name: 'A', text: 'interface A extends B, C', expect: ['B'] },
  { language: 'php', name: 'Foo', text: 'class Foo implements Bar', expect: [] },
  { language: 'php', name: 'Foo', text: 'myextends Foo', expect: [] },
  { language: 'php', name: 'Foo', text: 'extends(Foo)', expect: [] },
  { language: 'php', name: 'Foo', text: 'extends( A) extends  Foo.Bar', expect: ['Bar'] },
];

/** The TypeScript family rows: the lines of a class (its start line is 1), its name and its names. */
const TS_ROWS: Array<{ name: string; lines: string[]; expect: string[] }> = [
  { name: 'EditorPane', lines: ['export class EditorPane<M extends object = object> extends Composite<M> {'], expect: ['Composite'] },
  { name: 'A', lines: ['class A<T = () => void> extends B {'], expect: ['B'] },
  { name: 'A', lines: ['class A extends ns.Base {'], expect: ['Base'] },
  { name: 'A', lines: ["@Component({selector: 'x'}) class A extends B {"], expect: ['B'] },
  { name: 'A', lines: ['class A {'], expect: [] },
  { name: 'I', lines: ['interface I extends J, K {'], expect: ['J'] },
  { name: 'x', lines: ['const x = class extends Base {'], expect: ['Base'] },
  { name: 'B', lines: ['class A {} class B extends C {'], expect: ['C'] },
  { name: 'Z', lines: ['class A {} class B extends C {'], expect: [] },
  { name: 'B$', lines: ['class A {} class B$ extends C {'], expect: [] },
  { name: 'B$', lines: ['class A {} class B$x extends C {'], expect: ['C'] },
  { name: 'A', lines: ['class A', '  extends B', '{'], expect: ['B'] },
  { name: 'A', lines: ['class A extends f(() => 1) {'], expect: ['f'] },
  // The head is read over the first eight lines only: an `extends` on the ninth line is not read.
  { name: 'A', lines: ['class A', ...Array(7).fill(''), 'extends B {'], expect: [] },
  // The first `extends` has no name after it; the head's next `extends` is read, and the first gives nothing.
  { name: 'A', lines: ['class A extends (T extends U) {'], expect: ['U'] },
];

/** The inner names of the reference, on the written texts. */
const NAME_ROWS: Array<[string | null, string[]]> = [
  ['Foo', ['Foo']],
  ['a.b.Foo', ['Foo']],
  ['A::B::C', ['C']],
  ['App\\Models\\User', ['User']],
  ['Foo, Bar', ['Foo', 'Bar']],
  ['Foo.', ['']],
  ['a:::b', [':b']],
  ['a:b', ['a:b']],
  ['object, metaclass, Object', ['Object']],
  ['x.object', []],
  ['9lives', ['lives']],
  ['_a-b', ['_a', 'b']],
  ['', []],
  [null, []],
  // A lone surrogate inside a name's run ends the run; one between tokens is a separator.
  ['Foo\ud800Bar', ['Foo', 'Bar']],
  ['Foo \ud800, Bar', ['Foo', 'Bar']],
];

describe.skipIf(!kernelBuilt)('The supertypes a class head names, in the native kernel', () => {
  const kernel = () => getKernel()!;

  /** Asserts that the port answers each question as the reference does; returns how many answers held a name. */
  function compare(qs: Question[], label: string): number {
    clearLinesCache();
    const port: unknown[] = kernelSupers(kernel(), qs, qs.every((q) => q.hasGetFileLines));
    expect(port.length, `${label}: one answer a question`).toBe(qs.length);
    let held = 0;
    for (let i = 0; i < qs.length; i++) {
      const q = qs[i]!;
      const ref = refSupers(R, q);
      if (holdsName(ref)) held++;
      const want = JSON.stringify(ref);
      const got = JSON.stringify(port[i]);
      if (got !== want) {
        const shown = JSON.stringify({ language: q.language, name: q.name, startLine: q.startLine, endLine: q.endLine, hasGetFileLines: q.hasGetFileLines, text: q.text });
        expect(got, `${label}: ${shown}`).toBe(want);
      }
    }
    return held;
  }

  it('gives the written answer, through the reference and the port, on every row of the tables', () => {
    for (const row of ROWS) {
      const q: Question = { language: row.language, name: row.name, text: row.text, startLine: 1, endLine: 1, hasGetFileLines: true };
      expect(JSON.stringify(refSupers(R, q)), `reference: ${row.text}`).toBe(JSON.stringify(row.expect));
      expect(JSON.stringify(kernelSupers(kernel(), [q], true)[0]), `port: ${row.text}`).toBe(JSON.stringify(row.expect));
    }
    for (const row of TS_ROWS) {
      const text = row.lines.join('\n');
      for (const language of ['typescript', 'tsx', 'javascript', 'jsx']) {
        const q: Question = { language, name: row.name, text, startLine: 1, endLine: row.lines.length, hasGetFileLines: true };
        expect(JSON.stringify(refSupers(R, q)), `reference ${language}: ${text}`).toBe(JSON.stringify(row.expect));
        expect(JSON.stringify(kernelSupers(kernel(), [q], true)[0]), `port ${language}: ${text}`).toBe(JSON.stringify(row.expect));
      }
    }
    for (const [text, expected] of NAME_ROWS) {
      const want = JSON.stringify(expected);
      expect(JSON.stringify(refNames(R, text ?? undefined)), `reference names: ${JSON.stringify(text)}`).toBe(want);
      expect(JSON.stringify(kernelNames(kernel(), [text])[0]), `port names: ${JSON.stringify(text)}`).toBe(want);
    }
  });

  it('answers the dispatcher the same way: by language, by missing file, and at the edges of the file', () => {
    const sample = ['class A extends B {', 'x', 'y', 'z', '}'];
    const text = sample.join('\n');
    const starts = [0, 1, 2, 5, 6, 7];
    const qs: Question[] = [];
    for (const hasGetFileLines of [true, false]) {
      for (const language of ['go', ...HEAD_LANGUAGES, 'python', 'java', 'csharp', 'kotlin']) {
        for (const startLine of starts) {
          for (const endLine of [startLine, startLine - 1, startLine + 3]) {
            qs.push({ language, name: 'A', text, startLine, endLine: Math.max(0, endLine), hasGetFileLines });
          }
        }
        // A file the context does not have.
        for (const startLine of starts) qs.push({ language, name: 'A', text: null, startLine, endLine: startLine, hasGetFileLines });
      }
    }
    // The by-name languages: the port answers byName; the reference is not asked.
    const port: unknown[] = kernelSupers(kernel(), [
      ...['dart', 'swift', 'objc', 'scala'].map((language) => ({ language, name: 'A', text, startLine: 1, endLine: 5, hasGetFileLines: true })),
    ], true);
    expect(port).toEqual(['byName', 'byName', 'byName', 'byName']);
    expect([...BY_NAME].sort()).toEqual(['dart', 'objc', 'scala', 'swift']);
    // Every other question, against the reference (the by-name ones are not in this batch).
    let held = 0;
    for (const hasGetFileLines of [true, false]) {
      const batch = qs.filter((q) => q.hasGetFileLines === hasGetFileLines);
      held += compare(batch, `dispatcher (getFileLines ${hasGetFileLines})`);
    }
    expect(held).toBeGreaterThan(0);
  });

  it('gives the reference answer on 20,000 generated heads for each of Pascal, Ruby, PHP and TypeScript, at three starts and three names', () => {
    const report: string[] = [];
    // Two populations: the even heads from the looser generator, the odd ones from the tighter.
    for (const language of ['pascal', 'ruby', 'php', 'typescript']) {
      const rand = rng(14);
      const loose: Question[] = [];
      const tight: Question[] = [];
      for (let i = 0; i < 20_000; i++) {
        const isTight = i % 2 === 1;
        const text = headText(rand, language, isTight);
        (isTight ? tight : loose).push(...questionsFor(rand, language, text, true));
      }
      const heldLoose = compare(loose, `${language} generated, looser half`);
      const heldTight = compare(tight, `${language} generated, tighter half`);
      const pct = (h: number, n: number) => ((100 * h) / n).toFixed(1);
      report.push(
        `${language}: looser half ${loose.length} questions, ${heldLoose} hold a name (${pct(heldLoose, loose.length)}%); ` +
          `tighter half ${tight.length} questions, ${heldTight} hold a name (${pct(heldTight, tight.length)}%)`,
      );
      // The bar of over a fifth. Over half is out of reach with this start grid: the start past the file
      // never holds a name, and a one-line head holds at the other two starts only.
      expect(heldTight / tight.length, `${language}: the tighter half holds a name in too few answers`).toBeGreaterThan(0.2);
    }
    console.log(report.join('\n'));
  }, 600_000);

  it('gives the reference answer on the CRLF texts, on a context without getFileLines, and on tsx, javascript and jsx', () => {
    const report: string[] = [];
    // CRLF texts (5,000 a language).
    for (const language of ['pascal', 'ruby', 'php', 'typescript']) {
      const rand = rng(15);
      const qs: Question[] = [];
      for (let i = 0; i < 5_000; i++) qs.push(...questionsFor(rand, language, crlf(headText(rand, language, i % 2 === 1)), true));
      const held = compare(qs, `${language} CRLF`);
      report.push(`${language} CRLF: ${qs.length} questions, ${held} hold a name`);
    }
    // No getFileLines (5,000 a language): the reference reads the text through readFile alone.
    for (const language of ['pascal', 'ruby', 'php', 'typescript']) {
      const rand = rng(16);
      const qs: Question[] = [];
      for (let i = 0; i < 5_000; i++) qs.push(...questionsFor(rand, language, headText(rand, language, i % 2 === 1), false));
      const held = compare(qs, `${language} without getFileLines`);
      report.push(`${language} without getFileLines: ${qs.length} questions, ${held} hold a name`);
    }
    // tsx, javascript and jsx (2,000 heads each).
    for (const language of ['tsx', 'javascript', 'jsx']) {
      const rand = rng(17);
      const qs: Question[] = [];
      for (let i = 0; i < 2_000; i++) qs.push(...questionsFor(rand, language, headText(rand, language, i % 2 === 1), true));
      const held = compare(qs, `${language} generated`);
      report.push(`${language}: ${qs.length} questions, ${held} hold a name`);
    }
    console.log(report.join('\n'));
  }, 600_000);

  it('gives the reference inner names on 200,000 generated texts', () => {
    const rand = rng(14);
    const texts: Array<string | null> = [];
    for (let i = 0; i < 200_000; i++) texts.push(nameText(rand));
    const got = kernelNames(kernel(), texts);
    expect(got.length).toBe(texts.length);
    for (let i = 0; i < texts.length; i++) {
      const want = JSON.stringify(refNames(R, texts[i] ?? undefined));
      if (JSON.stringify(got[i]) !== want) expect(JSON.stringify(got[i]), `names of ${JSON.stringify(texts[i])}`).toBe(want);
    }
  }, 600_000);

  it('gives the reference tsClassHead on 200,000 generated heads', () => {
    const rand = rng(14);
    const langs = ['typescript', 'tsx', 'javascript', 'jsx', 'pascal', 'ruby', 'php'];
    const items = [];
    for (let i = 0; i < 200_000; i++) items.push(tsItem(rand, langs[i % langs.length]!));
    clearLinesCache();
    const got = kernelTsHead(kernel(), items);
    expect(got.length).toBe(items.length);
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const want = JSON.stringify(unitList(refTsClassHead(R, it.lines, it.name, it.startLine)));
      if (JSON.stringify(got[i]) !== want) expect(JSON.stringify(got[i]), `${JSON.stringify(it)}`).toBe(want);
    }
  }, 600_000);

  it('answers 20,000 questions on one file of 20,000 one-line classes in under 5 seconds', () => {
    const n = 20_000;
    const lines: string[] = [];
    for (let i = 0; i < n; i++) lines.push(`class C${i} extends B${i} {}`);
    const text = lines.join('\n');
    const qs: Question[] = [];
    for (let i = 0; i < n; i++) qs.push({ language: 'typescript', name: `C${i}`, text, startLine: i + 1, endLine: i + 1, hasGetFileLines: true });
    const ms = Number(kernelTimeSupers(kernel(), qs, true));
    expect(ms, `time:headSupertypes ${ms} ms`).toBeLessThan(5000);
    const port = kernelSupers(kernel(), qs, true);
    expect(port[0]).toEqual(['B0']);
    expect(port[n - 1]).toEqual([`B${n - 1}`]);
    console.log(`time:headSupertypes ${n} questions: ${ms.toFixed(1)} ms`);
  }, 600_000);
});

// ---------------------------------------------------------------- Python and the Java family

/** The written rows of the Python and Java-family tables (one class at start line 1; `end` when given). */
const H2_ROWS: Array<{ language: string; text: string; expect: string[]; end?: number }> = [
  { language: 'python', text: 'class A(B, C):', expect: ['B', 'C'] },
  { language: 'python', text: 'class A(Base[T], metaclass=ABCMeta):', expect: ['Base'] },
  { language: 'python', text: 'class A(models.Model):', expect: ['Model'] },
  { language: 'python', text: 'class Manager(BaseManager.from_queryset(QuerySet)):', expect: ['BaseManager', 'QuerySet'] },
  { language: 'python', text: 'class A:', expect: [] },
  { language: 'python', text: 'class A(object):', expect: [] },
  { language: 'python', text: 'class Repo[T: (int, str)](Base[T]):', expect: ['Base'] },
  { language: 'python', text: 'class A(\n    B,  # note\n    C,\n):', expect: ['B', 'C'] },
  { language: 'python', text: 'class A(\n    B,  # note\n    C,\n):', expect: [], end: 2 },
  { language: 'python', text: '    class Inner(Base):', expect: ['Base'] },
  { language: 'python', text: 'class A (B):', expect: ['B'] },
  { language: 'python', text: 'class A(B, x == y):', expect: ['B', 'x', 'y'] },
  { language: 'python', text: 'class A(B, **kwargs):', expect: ['B', 'kwargs'] },
  { language: 'python', text: 'class A(Generic[T], Protocol):', expect: ['Generic', 'Protocol'] },
  { language: 'python', text: 'class A(b.c.D, e):', expect: ['D', 'e'] },
  { language: 'python', text: 'class A](B):', expect: [] },
  { language: 'python', text: 'class A(B', expect: [], end: 1 },
  { language: 'python', text: 'class A(B):  # (C)', expect: ['B'] },
  { language: 'python', text: '# class A(B):', expect: [] },
  { language: 'python', text: 'class A(B, metaclass=Meta, x=1):', expect: ['B'] },
  { language: 'python', text: 'class A(B[C[D]], E[F]):', expect: ['B', 'E'] },
  // The unmatched `[` stays in the list `B[C`: the names are B and C.
  { language: 'python', text: 'class A(B[C):', expect: ['B', 'C'] },
  { language: 'java', text: 'public class Foo extends Bar implements Baz, Qux {', expect: ['Bar', 'Baz', 'Qux'] },
  { language: 'java', text: 'class Foo<T extends Comparable<T>> extends Bar<T> {', expect: ['Bar'] },
  { language: 'csharp', text: 'public class Foo : Bar, IBaz where T : class {', expect: ['Bar', 'IBaz'] },
  { language: 'kotlin', text: 'class Foo(val x: Int) : Bar(), Baz {', expect: ['Bar', 'Baz'] },
  { language: 'kotlin', text: 'data class Foo(x: Int)', expect: [] },
  { language: 'java', text: 'interface Foo extends Bar, Baz {', expect: ['Bar', 'Baz'] },
  { language: 'java', text: 'public class Foo {', expect: [] },
  { language: 'java', text: 'class Foo extends myList, Other {', expect: ['List', 'Other'] },
  { language: 'java', text: 'class Foo extends Bar // note {\nimplements Baz {', expect: ['Bar'] },
  { language: 'java', text: 'class Foo /* extends X */ extends Bar {', expect: ['Bar'] },
  { language: 'java', text: 'class Foo /* note\n */ extends Bar {', expect: ['Bar'] },
  { language: 'kotlin', text: 'object Foo : Bar()', expect: ['Bar'] },
  { language: 'kotlin', text: 'class Foo : Bar.Baz, Qux', expect: ['Baz', 'Qux'] },
  { language: 'java', text: 'record Point(int x, int y) implements Shape {', expect: ['Shape'] },
  { language: 'java', text: 'class Foo extends Bar implementsBaz {', expect: ['Baz'] },
  { language: 'csharp', text: 'public sealed class Foo : Bar<int>, IDisposable', expect: ['Bar', 'IDisposable'] },
  { language: 'csharp', text: 'struct S : IEquatable<S> {', expect: ['IEquatable'] },
  { language: 'kotlin', text: 'class Foo : Bar where T : Any {', expect: ['Bar'] },
  // Read from the reference: `/*/ extends X */` is one comment, closed by the later `*/`.
  { language: 'java', text: 'class Foo /*/ extends X */ extends Bar {', expect: ['Bar'] },
  // Read from the reference: a lone CR inside a line does not end the comment's search.
  { language: 'java', text: 'class Foo extends Bar\r/* x */ implements Baz {', expect: ['Bar', 'Baz'] },
  // Rows that the planted faults need (each answer read from the reference).
  { language: 'python', text: 'class A(a.b.c(D)):', expect: ['b', 'D'] },
  { language: 'python', text: 'class A(\n    Base\n    Mixin):', expect: ['Base', 'Mixin'] },
  { language: 'python', text: 'class A(B # x\r, C):', expect: ['B', 'x', 'C'] },
  { language: 'java', text: 'class Foo extends Bar // note\rimplements Baz {', expect: ['Bar'] },
  { language: 'java', text: 'class Foo extends /* Q,\r */ Bar {', expect: ['Q', 'Bar'] },
  { language: 'java', text: 'class Foo(x: Int, y: {) : Bar {', expect: ['Bar'] },
  { language: 'java', text: 'class Foo) extends Bar {', expect: ['Bar'] },
  { language: 'java', text: 'class Foo extends Barimplements Baz {', expect: ['Baz'] },
  // A `#` that ends a line outside any parentheses is a comment: the base list is read past it.
  { language: 'python', text: 'class A #\n(B):', expect: ['B'] },
  // The brackets of the base list are removed while any remain; an empty pair is one of them.
  { language: 'python', text: 'class A(B[]):', expect: ['B'] },
  // The head is read over the first nine lines only: an `extends` on the tenth line is not read.
  { language: 'java', text: 'class A' + '\n'.repeat(9) + 'extends B {', expect: [] },
];

const H2_LANGUAGES = ['python', 'java', 'csharp', 'kotlin'];

describe.skipIf(!kernelBuilt)('The supertypes a Python, Java, C# or Kotlin class head names, in the native kernel', () => {
  const kernel = () => getKernel()!;

  /** Asserts that the port answers each question as the reference does; returns how many answers held a name. */
  function compareH2(qs: Question[], label: string): number {
    clearLinesCache();
    const port: unknown[] = kernelSupers(kernel(), qs, qs.every((q) => q.hasGetFileLines));
    expect(port.length, `${label}: one answer a question`).toBe(qs.length);
    let held = 0;
    for (let i = 0; i < qs.length; i++) {
      const q = qs[i]!;
      const ref = refSupers(R, q);
      if (holdsName(ref)) held++;
      const want = JSON.stringify(ref);
      const got = JSON.stringify(port[i]);
      if (got !== want) {
        const shown = JSON.stringify({ language: q.language, name: q.name, startLine: q.startLine, endLine: q.endLine, hasGetFileLines: q.hasGetFileLines, text: q.text });
        expect(got, `${label}: ${shown}`).toBe(want);
      }
    }
    return held;
  }

  it('gives the written answer, through the reference and the port, on every row of the tables', () => {
    for (const row of H2_ROWS) {
      const lines = row.text.split(/\r?\n/);
      const q: Question = { language: row.language, name: 'A', text: row.text, startLine: 1, endLine: row.end ?? lines.length, hasGetFileLines: true };
      expect(JSON.stringify(refSupers(R, q)), `reference ${row.language}: ${JSON.stringify(row.text)}`).toBe(JSON.stringify(row.expect));
      expect(JSON.stringify(kernelSupers(kernel(), [q], true)[0]), `port ${row.language}: ${JSON.stringify(row.text)}`).toBe(JSON.stringify(row.expect));
    }
  });

  it('gives the reference answer on 20,000 generated heads for each of Python, Java, C# and Kotlin, at three starts and three names', () => {
    const report: string[] = [];
    // Two populations: the even heads from the looser generator, the odd ones from the tighter.
    for (const language of H2_LANGUAGES) {
      const rand = rng(14);
      const loose: Question[] = [];
      const tight: Question[] = [];
      for (let i = 0; i < 20_000; i++) {
        const isTight = i % 2 === 1;
        const text = headTextH2(rand, language, isTight);
        (isTight ? tight : loose).push(...questionsFor(rand, language, text, true));
      }
      const heldLoose = compareH2(loose, `${language} generated, looser half`);
      const heldTight = compareH2(tight, `${language} generated, tighter half`);
      const pct = (h: number, n: number) => ((100 * h) / n).toFixed(1);
      const line =
        `${language}: looser half ${loose.length} questions, ${heldLoose} hold a name (${pct(heldLoose, loose.length)}%); ` +
        `tighter half ${tight.length} questions, ${heldTight} hold a name (${pct(heldTight, tight.length)}%)\n`;
      report.push(line);
      process.stdout.write(line);
      expect(heldTight / tight.length, `${language}: the tighter half holds a name in too few answers`).toBeGreaterThan(0.2);
    }
    expect(report.length).toBe(H2_LANGUAGES.length);
  }, 600_000);

  it('gives the reference answer on the CRLF texts and on a context without getFileLines', () => {
    for (const language of H2_LANGUAGES) {
      const rand = rng(15);
      const qs: Question[] = [];
      for (let i = 0; i < 5_000; i++) qs.push(...questionsFor(rand, language, crlf(headTextH2(rand, language, i % 2 === 1)), true));
      const held = compareH2(qs, `${language} CRLF`);
      process.stdout.write(`${language} CRLF: ${qs.length} questions, ${held} hold a name\n`);
    }
    for (const language of H2_LANGUAGES) {
      const rand = rng(16);
      const qs: Question[] = [];
      for (let i = 0; i < 5_000; i++) qs.push(...questionsFor(rand, language, headTextH2(rand, language, i % 2 === 1), false));
      const held = compareH2(qs, `${language} without getFileLines`);
      process.stdout.write(`${language} without getFileLines: ${qs.length} questions, ${held} hold a name\n`);
    }
  }, 600_000);

  it('gives the reference pythonBaseList and classHead on 200,000 generated texts each', () => {
    const rand = rng(14);
    const items: Array<{ lines: string[]; startLine: number; endLine: number }> = [];
    const langs = ['python', 'java', 'csharp', 'kotlin'];
    for (let i = 0; i < 200_000; i++) {
      const text = headTextH2(rand, langs[i % langs.length]!, rand() < 0.5);
      const lines = text.split(/\r?\n/);
      const startLine = int0(rand, lines.length + 3);
      items.push({ lines, startLine, endLine: Math.max(0, startLine + int0(rand, 3) - 1) });
    }
    const leaves = items;
    clearLinesCache();
    const py = kernelPyBaseList(kernel(), leaves);
    const ch = kernelClassHeadText(kernel(), leaves);
    expect(py.length).toBe(items.length);
    expect(ch.length).toBe(items.length);
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const wantPy = JSON.stringify(refPythonBaseList(R, it.lines, it.startLine, it.endLine));
      if (JSON.stringify(py[i]) !== wantPy) expect(JSON.stringify(py[i]), `pythonBaseList ${JSON.stringify(it)}`).toBe(wantPy);
      const wantCh = JSON.stringify(refClassHeadText(R, it.lines, it.startLine));
      if (JSON.stringify(ch[i]) !== wantCh) expect(JSON.stringify(ch[i]), `classHead ${JSON.stringify(it)}`).toBe(wantCh);
    }
  }, 600_000);

  it('answers 20,000 questions on one file of 20,000 one-line classes in under 5 seconds, for Python and for Java', () => {
    const n = 20_000;
    const cases: Array<[string, (i: number) => string, (i: number) => string]> = [
      ['python', (i) => `class C${i}(B${i}):`, (i) => `B${i}`],
      ['java', (i) => `class C${i} extends B${i} {}`, (i) => `B${i}`],
    ];
    for (const [language, line, want] of cases) {
      const lines: string[] = [];
      for (let i = 0; i < n; i++) lines.push(line(i));
      const text = lines.join('\n');
      const qs: Question[] = [];
      for (let i = 0; i < n; i++) qs.push({ language, name: `C${i}`, text, startLine: i + 1, endLine: i + 1, hasGetFileLines: true });
      const ms = Number(kernelTimeSupers(kernel(), qs, true));
      expect(ms, `time:headSupertypes ${language} ${ms} ms`).toBeLessThan(5000);
      const port = kernelSupers(kernel(), qs, true);
      expect(port[0]).toEqual([want(0)]);
      expect(port[n - 1]).toEqual([want(n - 1)]);
      process.stdout.write(`time:headSupertypes ${language} ${n} questions: ${ms.toFixed(1)} ms\n`);
    }
  }, 600_000);

  describe('growth', () => {
    /** Sums of four runs of the port's time on one question, the least of three. */
    function growthMs(language: string, text: string): number {
      const q: Question = { language, name: 'A', text, startLine: 1, endLine: 1, hasGetFileLines: true };
      let least = Infinity;
      for (let again = 0; again < 3; again++) {
        let total = 0;
        for (let r = 0; r < 4; r++) total += kernelTimeSupers(kernel(), [q], true);
        least = Math.min(least, total);
      }
      return least;
    }

    /**
     * The form of the Pascal test file's judgeGrowth: the least of three at each size; each step's ratio
     * (the larger size over the smaller) below `ratio`, remeasured up to six times when it is not; the
     * largest size under `bound`. The ratios are judged off Windows only: there a reading follows the
     * memory a call touches, so a ratio between sizes misreads.
     */
    function judgeGrowth(label: string, sizes: number[], measure: (n: number) => number, ratio = 10, bound = 3000): void {
      const least = sizes.map((n) => Math.min(measure(n), measure(n), measure(n)));
      const ratios = process.platform !== 'win32';
      for (let k = 1; ratios && k < sizes.length; k++) {
        for (let again = 0; again < 6 && least[k]! / least[k - 1]! >= ratio; again++) {
          least[k - 1] = Math.min(least[k - 1]!, measure(sizes[k - 1]!));
          least[k] = Math.min(least[k]!, measure(sizes[k]!));
        }
        expect(least[k]! / least[k - 1]!, `${label} ${least.join(' / ')} ms`).toBeLessThan(ratio);
      }
      const last = sizes.length - 1;
      for (let again = 0; again < 6 && least[last]! >= bound; again++) least[last] = Math.min(least[last]!, measure(sizes[last]!));
      expect(least[last]!, `${label} ${least.join(' / ')} ms`).toBeLessThan(bound);
    }

    const SHAPES: Array<[string, string, (n: number) => string]> = [
      ['python brackets nested inside the base list', 'python', (n) => `class A(${'['.repeat(n)}a${']'.repeat(n)}):`],
      ['python base list with no `=`', 'python', (n) => `class A(${'ab'.repeat(n)}):`],
      ['java runs with no follower', 'java', (n) => `class Foo extends ${'A'.repeat(n)}`],
      ['java comments that never close', 'java', (n) => `class Foo ${'/* '.repeat(n)}`],
    ];
    for (const [label, language, make] of SHAPES) {
      it(`${label}: linear from 2,500 to 10,000 to 40,000 units`, () => {
        judgeGrowth(label, [2500, 10000, 40000], (n) => growthMs(language, make(n)));
      }, 300_000);
    }
  });
});

/** An integer in [0, n) from a generator (the block's own helper; the lib's `int` is not exported). */
function int0(rand: () => number, n: number): number {
  return Math.floor(rand() * n);
}
