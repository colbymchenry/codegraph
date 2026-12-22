/**
 * isReceiverLessCall and isBarePhpCall (src/resolution/name-matcher.ts) in the native kernel
 * (codegraph-kernel/src/resolve/bare_calls.rs), answer for answer, through
 * `debugResolveLookup('bareCall' | 'barePhpCall', …)` (docs/design/kernel-resolution.md, "Whether a call is written bare").
 *
 * - Written lines: the calls and non-calls the rule is written for (a keyword before the name, a
 *   receiver, a wrapper's tail, a statement's header, a spread, a backslash, a PHP `->` or `::`).
 * - Every line of up to 3 tokens of the vocabulary, and of up to 4 tokens of a small vocabulary, for
 *   four names, at every column of the line's whole columns and the columns that are not whole.
 * - 20,000 random lines (seed 12) in four languages, both steps.
 * - Time: 20,000 queries on a line of 200 units answer in under 2 seconds.
 *
 * The reference is the function's TypeScript, cut out of name-matcher.ts by name and transpiled
 * as the build compiles it (scripts/resolve-bare-calls-lib.mjs). Skipped when no kernel is built.
 */
import { afterAll, describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { getKernel } from '../src/extraction/kernel/loader';
// @ts-expect-error: an ES module script without types.
import {
  compareAll, frameBareCall, frameBarePhp, gridLines, gridQueries, kernelTime, randomQueries, referenceFromSource, timedLine,
  timedQueries, WRITTEN_BARE, WRITTEN_KEYWORDS, WRITTEN_PHP, writtenQueries,
  compareText, FAMILY_LANGUAGES, FAMILY_SHAPES, JS_FAMILY_LANGUAGES, oddColumns, textCases, withOddColumns,
} from '../scripts/resolve-bare-calls-lib.mjs';

/** Queries the cases this file adds or widens hold (the family shapes, the odd columns, the PHP and Go lines, the lines read without getFileLines). */
let newQueries = 0;
/** Each comparison's label and the queries it compared, written to CODEGRAPH_BARE_CALLS_COUNTS when that names a file. */
const counted: Array<[string, number]> = [];
afterAll(() => {
  process.stdout.write(`new queries in kernel-resolve-bare-calls.test.ts: ${newQueries}\n`);
  const out = process.env.CODEGRAPH_BARE_CALLS_COUNTS;
  if (out) fs.writeFileSync(out, counted.map(([label, n]) => `${n}\t${label}`).join('\n') + '\n');
});

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

// CODEGRAPH_BARE_CALLS_REFERENCE names another copy of the source, with one piece of the reference
// broken on purpose, to check that this file notices the break.
const REFERENCE_SOURCE = process.env.CODEGRAPH_BARE_CALLS_REFERENCE ?? path.join(REPO, 'src', 'resolution', 'name-matcher.ts');
const R = referenceFromSource(fs.readFileSync(REFERENCE_SOURCE, 'utf8'), ts);

interface Compared { count: number; difference: string | null }

/** Asserts the two sides agree on every query, and reports how many were compared. */
function expectSame(label: string, queries: Iterable<unknown>, kind: 'bare' | 'php', kernel: unknown): number {
  const r = compareAll(R, kernel, queries, kind) as Compared;
  console.log(`${label}: ${r.count} queries compared, ${r.difference === null ? 'no difference' : r.difference}`);
  counted.push([label, r.count]);
  expect(r.difference, label).toBeNull();
  return r.count;
}

describe.skipIf(!kernelBuilt)('bare calls in the native kernel', () => {
  const kernel = () => getKernel()!;

  it('(a) gives the reference answer on the written lines of a bare call', () => {
    const cases: Array<[string | null, string, number]> = [
      ...(WRITTEN_BARE as Array<[string | null, string, number]>),
      ...WRITTEN_KEYWORDS.map((k): [string, string, number] => [`${k} foo(x)`, 'foo', k.length + 1]),
      ['when foo(x)', 'foo', 5],
    ];
    const queries = writtenQueries(withOddColumns(cases), ['typescript', 'go', 'python']);
    expect(queries.length).toBeGreaterThanOrEqual(80);
    newQueries += expectSame('written bare-call lines (with the odd columns of each line)', queries, 'bare', kernel());
  });

  it('(b) gives the reference answer on the written lines of a PHP call', () => {
    const queries = writtenQueries(withOddColumns(WRITTEN_PHP as Array<[string | null, string, number]>), ['php', 'go', 'typescript']);
    expect(queries.length).toBeGreaterThanOrEqual(40);
    newQueries += expectSame('written PHP-call lines (with the odd columns of each line)', queries, 'php', kernel());
  });

  it('(f) gives the reference answer on the four shapes that depend on the JS/TS family, in each family language and in go and python', () => {
    const queries = writtenQueries(withOddColumns(FAMILY_SHAPES as Array<[string, string, number]>), FAMILY_LANGUAGES);
    expect(queries.length).toBeGreaterThanOrEqual(72);
    newQueries += expectSame('family shapes', queries, 'bare', kernel());
  });

  it("(f) holds the reference's JS_FAMILY to exactly the seven languages the lib writes out", () => {
    expect([...R.JS_FAMILY].sort()).toEqual([...JS_FAMILY_LANGUAGES].sort());
    expect(JS_FAMILY_LANGUAGES).toHaveLength(7);
  });

  it('(g) gives the reference answer on the lines of a text read through readFile only, LF and CRLF, from the lib\'s own split', () => {
    for (const step of ['bareCall', 'barePhpCall', 'goBareName']) {
      const cases = textCases(step);
      const r = compareText(R, kernel(), step, cases) as Compared;
      console.log(`text lines, ${step}: ${r.count} queries compared, ${r.difference === null ? 'no difference' : r.difference}`);
      counted.push([`text lines, ${step}`, r.count]);
      expect(r.difference, `text lines, ${step}`).toBeNull();
      newQueries += r.count;
    }
  });

  it('(c) gives the reference answer on every grid line at every column', () => {
    const lines = gridLines();
    console.log(`grid: ${lines.length} lines`);
    expectSame('grid bare calls (typescript, go)', gridQueries(lines, ['typescript', 'go']), 'bare', kernel());
    expectSame('grid PHP calls (php)', gridQueries(lines, ['php']), 'php', kernel());
  }, 1_800_000);

  it('(d) gives the reference answer on 20,000 random lines, both steps', () => {
    const queries = randomQueries(12, 20000);
    expectSame('random lines, bare calls', queries, 'bare', kernel());
    expectSame('random lines, PHP calls', queries, 'php', kernel());
  }, 600_000);

  it('(e) answers 20,000 queries on a 200-unit line in under 2 seconds', () => {
    const line = timedLine();
    const bare = timedQueries(line, 20000, 5, ['typescript']);
    const php = timedQueries(line, 20000, 5, ['php']);
    expectSame('timed bare calls', bare, 'bare', kernel());
    expectSame('timed PHP calls', php, 'php', kernel());
    const msBare = kernelTime(kernel(), 'bareCall', frameBareCall(R, bare));
    const msPhp = kernelTime(kernel(), 'barePhpCall', frameBarePhp(php));
    console.log(`time: bareCall ${msBare.toFixed(2)} ms, barePhpCall ${msPhp.toFixed(2)} ms for 20,000 queries`);
    expect(Number.isFinite(msBare) && msBare < 2000).toBe(true);
    expect(Number.isFinite(msPhp) && msPhp < 2000).toBe(true);
  }, 600_000);
});

// isGoBareName (Go): the same comparison on its own queries.
// @ts-expect-error: an ES module script without types.
import {
  compareGoBare, enumerate, fromText, frameGoBare, goGridQueries, GO_VOCAB, goRandomQueries, goTimedQueries,
} from '../scripts/resolve-bare-calls-lib.mjs';

interface GoWritten { line: string | null; name: string; column: number; kinds: 'both' | 'call' | 'non' }

/** Each written case as go queries (and the typescript ones given): a call, a non-call, or both, as the case says. */
function goWritten(cases: GoWritten[], languages: string[]) {
  const out: Array<Record<string, unknown>> = [];
  for (const c of cases) {
    for (const language of languages) {
      if (c.kinds !== 'non') out.push({ language, calls: true, name: c.name, callLine: c.line, line: c.line, column: c.column });
      if (c.kinds !== 'call') out.push({ language, calls: false, name: c.name, callLine: c.line, line: c.line, column: c.column });
    }
  }
  return out;
}

/** Each case with the odd columns of its line added (a case with no line has none). */
function withOddGo(cases: GoWritten[]): GoWritten[] {
  return cases.flatMap((c): GoWritten[] => (c.line === null
    ? [c]
    : [c, ...(oddColumns(c.line.length) as number[]).map((column) => ({ ...c, column }))]));
}

function expectSameGo(label: string, queries: Iterable<unknown>, kernel: unknown): number {
  const r = compareGoBare(R, kernel, queries) as Compared;
  console.log(`${label}: ${r.count} queries compared, ${r.difference === null ? 'no difference' : r.difference}`);
  counted.push([label, r.count]);
  expect(r.difference, label).toBeNull();
  return r.count;
}

describe.skipIf(!kernelBuilt)('Go bare names in the native kernel', () => {
  const kernel = () => getKernel()!;

  it('(a) gives the reference answer on the written Go lines', () => {
    const cases: GoWritten[] = [
      { line: 'var n Node', name: 'Node', column: 6, kinds: 'non' },
      { line: 'parser.Node', name: 'Node', column: 7, kinds: 'both' },
      { line: '...Node', name: 'Node', column: 3, kinds: 'both' },
      { line: '...chunks.Meta', name: 'Meta', column: 10, kinds: 'both' },
      { line: '&Event{}', name: 'Event', column: 1, kinds: 'both' },
      { line: 'x .Meta', name: 'Meta', column: 3, kinds: 'both' },
      { line: 'x.  Meta', name: 'Meta', column: 4, kinds: 'both' },
      { line: 'Walk(v, n)', name: 'Walk', column: 0, kinds: 'both' },
      { line: 'err[i].Error()', name: 'Error', column: 0, kinds: 'call' },
      { line: 'err[i].Error()', name: 'Error', column: 7, kinds: 'call' },
      { line: '(*Block)(pb)', name: 'Block', column: 0, kinds: 'call' },
      { line: '( * Block ) (pb)', name: 'Block', column: 0, kinds: 'call' },
      { line: '(Block)(pb)', name: 'Block', column: 0, kinds: 'call' },
      { line: '(*Block)pb', name: 'Block', column: 0, kinds: 'call' },
      { line: '(*Blocks)(pb)', name: 'Block', column: 0, kinds: 'call' },
      { line: '(*pkg.Block)(pb)', name: 'Block', column: 0, kinds: 'call' },
      // An empty string shifts how the later quotes pair when the blanking pattern does not take it.
      { line: 'r.Handle("", Index, "x")', name: 'Index', column: 0, kinds: 'non' },
      { line: 'r.Handle(``, Index, `x`)', name: 'Index', column: 0, kinds: 'non' },
      { line: 'r.Handle("", "Index", "x")', name: 'Index', column: 0, kinds: 'non' },
      { line: 'r.Handle(``, `Index`, `x`)', name: 'Index', column: 0, kinds: 'non' },
      { line: 'r.GET("/index", Index)', name: 'Index', column: 0, kinds: 'non' },
      { line: 'r.GET("/index", Index)', name: 'Index', column: 16, kinds: 'both' },
      { line: 'r.GET("/Index", h.Index)', name: 'Index', column: 0, kinds: 'non' },
      { line: 'r.GET(`/Index`, Index)', name: 'Index', column: 0, kinds: 'non' },
      { line: 'r.GET("/a\\"Index", x)', name: 'Index', column: 0, kinds: 'non' },
      { line: '"Index Index', name: 'Index', column: 0, kinds: 'non' },
      { line: '"Index Index', name: 'Index', column: 7, kinds: 'non' },
      { line: '"\\\rNode"', name: 'Node', column: 0, kinds: 'non' },
      { line: 'xIndex', name: 'Index', column: 0, kinds: 'both' },
      { line: 'Indexes', name: 'Index', column: 0, kinds: 'both' },
      { line: '_Index', name: 'Index', column: 0, kinds: 'both' },
      { line: '.Index', name: 'Index', column: 0, kinds: 'both' },
      { line: '1x(y)', name: '1x', column: 0, kinds: 'both' },
      { line: 'x-y(z)', name: 'x-y', column: 0, kinds: 'both' },
      { line: '(y)', name: '', column: 0, kinds: 'both' },
      { line: 'é(y)', name: 'é', column: 0, kinds: 'both' },
      { line: 'x.y(z)', name: 'x.y', column: 0, kinds: 'both' },
      { line: 'Node', name: 'Node', column: 0, kinds: 'both' },
      { line: '*Node', name: 'Node', column: 1, kinds: 'both' },
      { line: '"Node"', name: 'Node', column: 1, kinds: 'both' },
      { line: '`Node`', name: 'Node', column: 1, kinds: 'both' },
      { line: 'x := &Node{}', name: 'Node', column: 7, kinds: 'both' },
      { line: 'func f(n Node) {}', name: 'Node', column: 9, kinds: 'both' },
      { line: 'case Node:', name: 'Node', column: 5, kinds: 'both' },
      { line: '[]Node{}', name: 'Node', column: 2, kinds: 'both' },
      { line: 'map[string]Node', name: 'Node', column: 11, kinds: 'both' },
      { line: null, name: 'Node', column: 0, kinds: 'both' },
      { line: 'Node', name: 'Node', column: NaN, kinds: 'both' },
      { line: 'Node', name: 'Node', column: -1, kinds: 'both' },
      { line: 'Node', name: 'Node', column: 0.5, kinds: 'both' },
      { line: 'Node', name: 'Node', column: Infinity, kinds: 'both' },
      { line: 'Node', name: 'Node', column: 5, kinds: 'both' },
      { line: 'x.Node', name: 'Node', column: 2, kinds: 'both' },
      { line: 'x.Node', name: 'Node', column: NaN, kinds: 'both' },
      { line: 'x.Node', name: 'Node', column: -1, kinds: 'both' },
      { line: 'x.Node', name: 'Node', column: 0.5, kinds: 'both' },
      { line: 'x.Node', name: 'Node', column: Infinity, kinds: 'both' },
      { line: 'x.Node', name: 'Node', column: 7, kinds: 'both' },
    ];
    const queries = [
      ...goWritten(withOddGo(cases), ['go']),
      ...goWritten([{ line: 'Node', name: 'Node', column: 0, kinds: 'both' }, { line: 'x.Node', name: 'Node', column: 2, kinds: 'both' }], ['typescript']),
    ];
    expect(queries.length).toBeGreaterThanOrEqual(90);
    newQueries += expectSameGo('written Go lines (with the odd columns of each line)', queries, kernel());
  });

  it('(b) gives the reference answer where the two lines differ (a text with a \\r before its \\n)', () => {
    const texts: Array<[string, string]> = [
      ['Walk(v)\r\nx', 'Walk'], ['Walk\r\n(v)', 'Walk'], ['Node\r\n', 'Node'], ['x.\r\nNode', 'Node'],
      ['Walk(v)\nx', 'Walk'], ['Walk\n(v)', 'Walk'], ['Node\n', 'Node'], ['x.\nNode', 'Node'],
    ];
    const queries: Array<Record<string, unknown>> = [];
    for (const [text, name] of texts) {
      for (const column of [0, 2]) {
        for (const calls of [true, false]) queries.push({ ...fromText(text), language: 'go', calls, name, column });
      }
    }
    expect(queries.length).toBeGreaterThanOrEqual(16);
    expectSameGo('two-line texts', queries, kernel());
  });

  it('(c) gives the reference answer on every grid line at every column', () => {
    const lines = enumerate(GO_VOCAB, 3);
    console.log(`go grid: ${lines.length} lines`);
    expectSameGo('go grid (Node, f, foo; call and non-call)', goGridQueries(lines), kernel());
  }, 1_800_000);

  it('(d) gives the reference answer on 20,000 random Go lines', () => {
    expectSameGo('go random lines (seed 13)', goRandomQueries(13, 20000), kernel());
  }, 600_000);

  it('(e) answers 20,000 queries on a 200-unit line in under 2 seconds', () => {
    const line = timedLine();
    const queries = goTimedQueries(line, 20000, 5);
    expectSameGo('timed go names', queries, kernel());
    const ms = kernelTime(kernel(), 'goBareName', frameGoBare(queries));
    console.log(`time: goBareName ${ms.toFixed(2)} ms for 20,000 queries`);
    expect(Number.isFinite(ms) && ms < 2000).toBe(true);
  }, 600_000);
});

// The growth checks: the port's time with the length of the line, for the same 20,000 queries.
// @ts-expect-error: an ES module script without types.
import { GROWTH_SHAPES, portGrowth, refGrowth } from '../scripts/resolve-bare-calls-lib.mjs';

interface Shape { id: string; make: (units: number) => { line: string; name: string; column: number; calls: boolean } }

describe.skipIf(!kernelBuilt)('bare-call growth in the native kernel', () => {
  const kernel = () => getKernel()!;
  const shape = (id: string): Shape => (GROWTH_SHAPES as Shape[]).find((s) => s.id === id)!;
  /** The port's milliseconds for `count` queries on the shape's line of `units` units (least of three inside). */
  const port = (step: string, id: string, units: number, count: number): number =>
    (portGrowth(R, kernel(), step, shape(id).make(units), count) as { ms: number }).ms;

  /** Held to the reference on the shape's short line, before any time is taken. */
  function same(step: string, id: string, units: number): void {
    const q = shape(id).make(units);
    const want = (refGrowth(R, step, q, 200) as { answer: unknown }).answer;
    const got = (portGrowth(R, kernel(), step, q, 200) as { answers: boolean[] }).answers;
    expect(got.every((a) => a === want), `${step} (${id}) at ${units} units: reference ${String(want)}`).toBe(true);
  }

  /**
   * The least of the small and the large time. A time under 5 ms counts as 5 ms. A ratio of ten or
   * more is measured again (the small and the large), up to six times, and judged by the least of each.
   */
  function growth(step: string, id: string, small: number, large: number, count: number): { s: number; l: number } {
    let s = port(step, id, small, count);
    let l = port(step, id, large, count);
    for (let again = 0; again < 6 && l / Math.max(s, 5) >= 10; again++) {
      s = Math.min(s, port(step, id, small, count));
      l = Math.min(l, port(step, id, large, count));
    }
    return { s, l };
  }

  for (const step of ['bareCall', 'barePhpCall', 'goBareName']) {
    it(`${step}: shape (i), a word of one letter before the name, takes under ten times 2,000 repeats at 200,000 repeats, and under 2 seconds`, () => {
      same(step, 'i', 200);
      const { s, l } = growth(step, 'i', 2000, 200000, 20000);
      console.log(`growth ${step} (i): ${s.toFixed(2)} ms at 2,000 units, ${l.toFixed(2)} ms at 200,000 units (20,000 queries)`);
      expect(l / Math.max(s, 5), `${step} (i): ${s.toFixed(2)} ms at 2,000 units, ${l.toFixed(2)} ms at 200,000 units`).toBeLessThan(10);
      expect(l, `${step} (i): ${l.toFixed(2)} ms at 200,000 units`).toBeLessThan(2000);
    }, 900_000);
  }

  it('bareCall: shape (v), where the word before the name is the whole line, grows with that word and no faster: under thirty times from 2,000 to 20,000 units (20,000 queries)', () => {
    same('bareCall', 'v', 200);
    const { s, l } = growth('bareCall', 'v', 2000, 20000, 20000);
    console.log(`growth bareCall (v): ${s.toFixed(2)} ms at 2,000 units, ${l.toFixed(2)} ms at 20,000 units (20,000 queries)`);
    expect(l / Math.max(s, 5), `bareCall (v): ${s.toFixed(2)} ms at 2,000 units, ${l.toFixed(2)} ms at 20,000 units`).toBeLessThan(30);
  }, 900_000);

  it('goBareName: shape (iii) on 20,000 units takes under twenty times 2,000 units (2,000 queries)', () => {
    same('goBareName', 'iii', 200);
    const { s, l } = growth('goBareName', 'iii', 2000, 20000, 2000);
    console.log(`growth goBareName (iii): ${s.toFixed(2)} ms at 2,000 units, ${l.toFixed(2)} ms at 20,000 units (2,000 queries)`);
    expect(l / Math.max(s, 5), `goBareName (iii): ${s.toFixed(2)} ms at 2,000 units, ${l.toFixed(2)} ms at 20,000 units`).toBeLessThan(20);
  }, 900_000);
});
