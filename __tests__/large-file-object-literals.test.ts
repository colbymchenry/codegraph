/**
 * A call through an object literal (`holder.member()`) costs what it reads of
 * its own, not its holder's whole text.
 *
 * A compiled bundle keeps its code in a few object literals of megabytes
 * (`var J={…},A={…},B={…}` in a Flutter web build) and calls through them tens
 * of thousands of times (`A.m(…)`). Each such call sliced the holder's lines,
 * joined them, blanked its comments and strings, split it into members and
 * read every member to the last one of the key: a 2.7 MB build took a minute
 * and a half. A holder is now read once (its text, its members, where its
 * lines start) and kept while the text it was read from is the text the
 * context hands out.
 *
 * What the faster path must still decide as the slow one did: the last member
 * of a key wins; a spread or a computed key throws away what came before it;
 * a nested literal's member, a word in a comment or a string and a helper in a
 * member's body are no members; a call takes a callable member only; two
 * holders declared on one line are each read from their own columns. And the
 * memo must not make an answer depend on what was asked before, nor outlive
 * the text it was read from.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import {
  clearNameMatcherMemos,
  objectLiteralMemberBinding,
  resolveObjectLiteralBinding,
  resolveObjectLiteralMember,
} from '../src/resolution/name-matcher';
import type { ResolutionContext } from '../src/resolution/types';
import type { Node, UnresolvedRef } from '../src/types';

// A test over two seconds here has a limit of twenty times what it takes on a laptop, or more.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// ---------------------------------------------------------------------------------------------
// The functions on a context made from data
// ---------------------------------------------------------------------------------------------

let nextId = 0;
function node(kind: Node['kind'], name: string, filePath: string, startLine: number, startColumn: number, endLine: number, endColumn: number, signature?: string): Node {
  return {
    id: `${kind}:${filePath}:${name}:${startLine}:${startColumn}:${nextId++}`,
    kind, name, qualifiedName: name, filePath, language: 'javascript',
    startLine, endLine, startColumn, endColumn, signature, updatedAt: 0,
  } as Node;
}

/** A context over one or more files: their nodes as given, their text split into lines once, as the resolver does. */
function contextOf(files: Map<string, { text: string | null; nodes: Node[] }>): ResolutionContext & { edit(file: string, text: string | null): void } {
  const lines = new Map<string, string[]>();
  const byId = new Map<string, Node>();
  for (const f of files.values()) for (const n of f.nodes) byId.set(n.id, n);
  return {
    getNodesInFile: (filePath: string) => files.get(filePath)?.nodes ?? [],
    getNodeById: (id: string) => byId.get(id) ?? null,
    readFile: (filePath: string) => files.get(filePath)?.text ?? null,
    getFileLines: (filePath: string) => {
      const file = files.get(filePath);
      if (!file || file.text === null) return null;
      if (!lines.has(filePath)) lines.set(filePath, file.text.split(/\r?\n/));
      return lines.get(filePath)!;
    },
    /** The file's text changes, and the context hands out new lines for it (as a sync's cleared caches do). */
    edit(filePath: string, text: string | null) {
      files.get(filePath)!.text = text;
      lines.delete(filePath);
    },
  } as unknown as ResolutionContext & { edit(file: string, text: string | null): void };
}

const refTo = (name: string, kind: UnresolvedRef['referenceKind'] = 'calls'): UnresolvedRef =>
  ({ fromNodeId: 'caller', referenceName: name, referenceKind: kind, line: 1, column: 0, filePath: 'use.js', language: 'javascript' }) as UnresolvedRef;
const member = (holder: Node, name: string, context: ResolutionContext, kind: UnresolvedRef['referenceKind'] = 'calls'): string | null =>
  resolveObjectLiteralMember(holder, name, refTo(name, kind), context, 0.85, 'instance-method')?.targetNodeId ?? null;

/**
 * `export const api = {` and a member a line, `m<i>(x) { return x + <i>; },`, then twenty
 * small holders on a line each, `export const s<k> = { a() {}, b: f, c: 1 };`.
 */
function bigHolder(count: number) {
  const file = 'api.js';
  const lines = ['export const api = {'];
  const members: Node[] = [];
  for (let i = 0; i < count; i++) {
    const text = `  m${i}(x) { return x + ${i}; },`;
    members.push(node('function', `m${i}`, file, i + 2, 2, i + 2, text.length - 1));
    lines.push(text);
  }
  lines.push('};');
  const holder = node('constant', 'api', file, 1, 13, count + 2, 1, '= {');
  const small: Array<{ holder: Node; a: Node }> = [];
  for (let k = 0; k < 20; k++) {
    const text = `export const s${k} = { a() {}, b: f, c: 1 };`;
    const line = lines.length + 1;
    const h = node('constant', `s${k}`, file, line, 13, line, text.length - 1, '= {');
    const a = node('function', 'a', file, line, 13 + `s${k} = { `.length, line, 13 + `s${k} = { a() {}`.length);
    small.push({ holder: h, a });
    lines.push(text);
  }
  const f = node('function', 'f', file, lines.length + 1, 0, lines.length + 1, 15);
  lines.push('function f() {}');
  const nodes = [holder, ...members, ...small.flatMap((s) => [s.holder, s.a]), f];
  return { file, text: lines.join('\n'), nodes, holder, members, small, f };
}

/** Every member of the big holder called once, each between calls through the small ones, on a fresh context; the time. */
function callEach(count: number): number {
  const big = bigHolder(count);
  const context = contextOf(new Map([[big.file, { text: big.text, nodes: big.nodes }]]));
  const started = performance.now();
  for (let i = 0; i < count; i++) {
    expect(member(big.holder, `m${i}`, context)).toBe(big.members[i]!.id);
    const small = big.small[i % big.small.length]!;
    expect(member(small.holder, 'a', context)).toBe(small.a.id);
    expect(objectLiteralMemberBinding(small.holder, 'b', context)).toBe('f');
  }
  return performance.now() - started;
}

/**
 * The time at three sizes, each four times the one before. A step may take eight times as long
 * (four is linear, sixteen the square) and the largest has a bound. A step or a bound over its
 * limit is measured again, up to six more times, and judged by the least: a loaded machine has
 * bad seconds, the square has no good ones. Sizes are measured smallest first and a step that
 * fails is not followed by a larger one: the square of the largest would take minutes.
 */
function linearAtThreeSizes(sizes: [number, number, number], time: (size: number) => number, boundMs: number): number[] {
  const least = [time(sizes[0])];
  for (let s = 1; s < sizes.length; s++) {
    least[s] = time(sizes[s]!);
    const over = (): boolean => least[s]! > 8 * Math.max(least[s - 1]!, 5) || (s === sizes.length - 1 && least[s]! > boundMs);
    for (let again = 0; again < 6 && over(); again++) {
      least[s - 1] = Math.min(least[s - 1]!, time(sizes[s - 1]!));
      least[s] = Math.min(least[s]!, time(sizes[s]!));
    }
    expect(least[s], `${sizes[s]} against ${sizes[s - 1]}: ${least.map((ms) => ms.toFixed(0)).join(', ')} ms`).toBeLessThanOrEqual(8 * Math.max(least[s - 1]!, 5));
  }
  expect(least[2]).toBeLessThan(boundMs);
  return least;
}

/**
 * A script minified to one line: `var A={m0:function(t){return t+0},…,z:0},B=wrap({…});`, then a
 * function a call. B is no `name = {…}` (its literal is an argument), so its members are found
 * by containment alone, and a function nested in a member's body (`call` in `run`) is no member.
 */
function minifiedHolder(count: number) {
  const file = 'min.js';
  let text = 'var A={';
  const members: Node[] = [];
  for (let i = 0; i < count; i++) {
    const unit = `m${i}:function(t){return t+${i}},`;
    members.push(node('function', `m${i}`, file, 1, text.length, 1, text.length + unit.length - 1));
    text += unit;
  }
  text += 'z:0}';
  const holder = node('variable', 'A', file, 1, 4, 1, text.length, '= {');
  text += ',B=wrap({';
  const bStart = text.indexOf('B=wrap');
  const runText = 'run:function(){var call=function(){};return call}';
  const run = node('function', 'run', file, 1, text.length, 1, text.length + runText.length);
  const callAt = text.length + runText.indexOf('call=');
  const call = node('function', 'call', file, 1, callAt, 1, callAt + 'call=function(){}'.length);
  text += `${runText},`;
  const go = node('function', 'go', file, 1, text.length, 1, text.length + 'go:function(){}'.length);
  text += 'go:function(){}});';
  const wrapped = node('variable', 'B', file, 1, bStart, 1, text.length - 1, '= wrap({');
  const callers: Node[] = [];
  for (let i = 0; i < count; i++) {
    const unit = `function f${i}(){return A.m${i}(${i})}`;
    callers.push(node('function', `f${i}`, file, 1, text.length, 1, text.length + unit.length));
    text += unit;
  }
  // `{k:f}` names `f`: inside `w(f)` its parameter, outside the function `f`.
  const at = (piece: string, from = 0): number => text.indexOf(piece, from);
  text += 'function f(){}function w(f){var C={k:f};return C}var D={k:f};';
  const f = node('function', 'f', file, 1, at('function f(){}'), 1, at('function f(){}') + 'function f(){}'.length);
  const w = node('function', 'w', file, 1, at('function w('), 1, at('return C}') + 'return C}'.length, '(f)');
  const shadowed = node('variable', 'C', file, 1, at('C={k:f}'), 1, at('C={k:f}') + 'C={k:f}'.length, '= {');
  const plain = node('variable', 'D', file, 1, at('D={k:f}'), 1, at('D={k:f}') + 'D={k:f}'.length, '= {');
  return {
    file, text, nodes: [holder, ...members, wrapped, run, call, go, ...callers, f, w, shadowed, plain],
    holder, members, wrapped, run, call, go, f, w, shadowed, plain,
  };
}

describe('a call through an object literal reads its holder once', () => {
  it('costs the same for each member of a holder of thousands, between calls through twenty others', () => {
    // Each call read the whole holder: 16,000 members took minutes.
    linearAtThreeSizes([1_000, 4_000, 16_000], callEach, 20_000);
  }, 120_000);

  it('costs the same for each member of a holder minified to one line', () => {
    // Every node of the line is around every member: each call read them all.
    const time = (count: number): number => {
      const min = minifiedHolder(count);
      const context = contextOf(new Map([[min.file, { text: min.text, nodes: min.nodes }]]));
      const started = performance.now();
      for (let i = 0; i < count; i++) expect(member(min.holder, `m${i}`, context)).toBe(min.members[i]!.id);
      // B's members by containment: `call` is run's own, no member of B.
      expect(member(min.wrapped, 'run', context)).toBe(min.run.id);
      expect(member(min.wrapped, 'go', context)).toBe(min.go.id);
      expect(member(min.wrapped, 'call', context)).toBeNull();
      expect(member(min.wrapped, 'call', context, 'references')).toBeNull();
      // A parameter of the function around a literal shadows the function its member names.
      expect(resolveObjectLiteralBinding(min.shadowed, 'k', refTo('k'), context)).toBeNull();
      expect(resolveObjectLiteralBinding(min.plain, 'k', refTo('k'), context)?.targetNodeId).toBe(min.f.id);
      return performance.now() - started;
    };
    linearAtThreeSizes([1_000, 4_000, 16_000], time, 20_000);
  }, 120_000);

  it('costs the same for each of thousands of holders whose members share their names', () => {
    // `export const h<k> = { a() {}, b: 1 };`, a line each: every call through one read every
    // `a` of the file.
    const time = (count: number): number => {
      const file = 'many.js';
      const nodes: Node[] = [];
      const holders: Array<{ holder: Node; a: Node; b: Node }> = [];
      const lines: string[] = [];
      for (let k = 0; k < count; k++) {
        const text = `export const h${k} = { a() {}, b: 1 };`;
        const at = (piece: string): number => text.indexOf(piece);
        const holder = node('constant', `h${k}`, file, k + 1, at(`h${k}`), k + 1, text.length - 1, '= {');
        const a = node('function', 'a', file, k + 1, at('a()'), k + 1, at('a()') + 'a() {}'.length);
        const b = node('property', 'b', file, k + 1, at('b:'), k + 1, at('b:') + 'b: 1'.length);
        nodes.push(holder, a, b);
        holders.push({ holder, a, b });
        lines.push(text);
      }
      const context = contextOf(new Map([[file, { text: lines.join('\n'), nodes }]]));
      const started = performance.now();
      for (const { holder, a, b } of holders) {
        expect(member(holder, 'a', context)).toBe(a.id);
        expect(member(holder, 'b', context, 'references')).toBe(b.id);
        expect(member(holder, 'b', context)).toBeNull();
      }
      return performance.now() - started;
    };
    linearAtThreeSizes([1_000, 4_000, 16_000], time, 20_000);
  }, 120_000);

  it('costs the same for each call through sixteen holders called in turn, none twice in a row', () => {
    // With the last eight holders kept, nearly every call met a holder just dropped and read it again.
    const time = (count: number): number => {
      const file = 'sixteen.js';
      const per = count / 16;
      const lines: string[] = [];
      const nodes: Node[] = [];
      const holders: Node[] = [];
      const members: Node[] = [];
      for (let h = 0; h < 16; h++) {
        const first = lines.length + 1;
        lines.push(`export const h${h} = {`);
        for (let i = 0; i < per; i++) {
          const text = `  m${h * per + i}(x) { return x + ${i}; },`;
          members.push(node('function', `m${h * per + i}`, file, lines.length + 1, 2, lines.length + 1, text.length - 1));
          lines.push(text);
        }
        lines.push('};');
        holders.push(node('constant', `h${h}`, file, first, 13, lines.length, 1, '= {'));
      }
      nodes.push(...holders, ...members);
      const context = contextOf(new Map([[file, { text: lines.join('\n'), nodes }]]));
      const started = performance.now();
      // Member i * 7 + 3 of each holder in turn: the holder changes with every call.
      for (let i = 0; i < count; i++) {
        const h = (i * 7) % 16;
        const m = h * per + ((i * 7 + 3) % per);
        expect(member(holders[h]!, `m${m}`, context)).toBe(members[m]!.id);
        expect(member(holders[h]!, `m${(m + per) % count}`, context)).toBeNull();
      }
      return performance.now() - started;
    };
    linearAtThreeSizes([1_600, 6_400, 25_600], time, 20_000);
  }, 120_000);

  it('decides on a line of many nodes as on a line of few', () => {
    // Below the number of nodes around a line where the callables are asked by range, the
    // nodes are read as before; the same holders on a crowded line must answer the same.
    for (const count of [3, 200]) {
      const min = minifiedHolder(count);
      const context = contextOf(new Map([[min.file, { text: min.text, nodes: min.nodes }]]));
      expect(member(min.wrapped, 'call', context), `${count}`).toBeNull();
      expect(member(min.wrapped, 'run', context), `${count}`).toBe(min.run.id);
      expect(resolveObjectLiteralBinding(min.shadowed, 'k', refTo('k'), context), `${count}`).toBeNull();
      expect(resolveObjectLiteralBinding(min.plain, 'k', refTo('k'), context)?.targetNodeId, `${count}`).toBe(min.f.id);
      // A function with the candidate's very range is no body around it; one starting where it
      // starts and ending past it is.
      const twin = { ...min.call, id: 'twin', kind: 'method' as const };
      const longer = { ...min.call, id: 'longer', name: 'longer', endColumn: min.call.endColumn + 1 };
      const withTwin = contextOf(new Map([[min.file, { text: min.text, nodes: [...min.nodes.filter((n) => n.id !== min.run.id), twin] }]]));
      expect(member(min.wrapped, 'call', withTwin, 'references'), `${count} twin`).toBe(min.call.id);
      const withLonger = contextOf(new Map([[min.file, { text: min.text, nodes: [...min.nodes.filter((n) => n.id !== min.run.id), longer] }]]));
      expect(member(min.wrapped, 'call', withLonger), `${count} longer`).toBeNull();
      // A function starting where the literal starts, and ending past it, holds it too.
      const sameStart = { ...min.w, id: 'sameStart', startColumn: min.shadowed.startColumn, endColumn: min.shadowed.endColumn + 1 };
      const withSameStart = contextOf(new Map([[min.file, { text: min.text, nodes: [...min.nodes.filter((n) => n.id !== min.w.id), sameStart] }]]));
      expect(resolveObjectLiteralBinding(min.shadowed, 'k', refTo('k'), withSameStart), `${count} same start`).toBeNull();
      const endsBefore = { ...sameStart, id: 'endsBefore', endColumn: min.shadowed.endColumn - 1 };
      const withEndsBefore = contextOf(new Map([[min.file, { text: min.text, nodes: [...min.nodes.filter((n) => n.id !== min.w.id), endsBefore] }]]));
      expect(resolveObjectLiteralBinding(min.shadowed, 'k', refTo('k'), withEndsBefore)?.targetNodeId, `${count} ends before`).toBe(min.f.id);
    }
  });

  it('answers as if asked for the first time, in any order', () => {
    const big = bigHolder(300);
    const files = () => new Map([[big.file, { text: big.text, nodes: big.nodes }]]);
    const names = [...big.members.map((m) => m.name), 'a', 'b', 'c', 'zz', 'constructor', '__proto__', 'api'];
    const fresh = (holder: Node, name: string, kind: UnresolvedRef['referenceKind']) => member(holder, name, contextOf(files()), kind);
    const shared = contextOf(files());
    const holders = [big.holder, ...big.small.map((s) => s.holder)];
    // Holders interleaved, names backwards: more holders than are kept, each asked again and again.
    for (let round = 0; round < 3; round++) {
      for (const name of [...names].reverse()) {
        for (const holder of holders) {
          for (const kind of ['calls', 'references'] as const) {
            expect(member(holder, name, shared, kind), `${holder.name}.${name} (${kind})`).toBe(fresh(holder, name, kind));
          }
        }
      }
    }
  }, 120_000);

  it('reads the new text when the context hands out new lines, without a clear', () => {
    const text = 'export const api = {\n  run() { return 1; },\n  ran: () => 2,\n};\n';
    const holder = node('constant', 'api', 'api.js', 1, 13, 4, 1, '= {');
    const run = node('function', 'run', 'api.js', 2, 2, 2, 22);
    const ran = node('function', 'ran', 'api.js', 3, 2, 3, 14);
    const context = contextOf(new Map([['api.js', { text, nodes: [holder, run, ran] }]]));
    expect(member(holder, 'run', context)).toBe(run.id);
    expect(member(holder, 'ran', context)).toBe(ran.id);
    // The same length, the members' names traded: the holder's range is the same.
    context.edit('api.js', 'export const api = {\n  ran() { return 1; },\n  run: () => 2,\n};\n');
    expect(member(holder, 'run', context)).toBeNull();
    expect(member(holder, 'ran', context)).toBeNull();
    expect(objectLiteralMemberBinding(holder, 'run', context)).toBeNull();
  });

  it('remembers no members for a holder whose text cannot be read', () => {
    const holder = node('constant', 'api', 'api.js', 1, 13, 3, 1, '= {');
    const run = node('function', 'run', 'api.js', 2, 2, 2, 22);
    const context = contextOf(new Map<string, { text: string | null; nodes: Node[] }>([['api.js', { text: null, nodes: [holder, run] }]]));
    // No text: containment alone, as it always was.
    expect(member(holder, 'run', context)).toBe(run.id);
    // The text can be read now, and a spread after `run` hides it.
    context.edit('api.js', 'export const api = {\n  run() { return 1; }, ...base,\n};\n');
    expect(member(holder, 'run', context)).toBeNull();
    context.edit('api.js', 'export const api = {\n  run() { return 1; },\n};\n');
    expect(member(holder, 'run', context)).toBe(run.id);
    expect(member(holder, 'stop', context)).toBeNull();
    context.edit('api.js', null);
    expect(member(holder, 'run', context)).toBe(run.id);
  });

  it('tells apart two holders of one name in one file', () => {
    const text = 'function one() {\n  const api = { run() { return 1; } };\n  return api.run();\n}\nfunction two() {\n  const api = { stop() { return 2; } };\n  return api.stop();\n}\n';
    const first = node('constant', 'api', 'two.js', 2, 8, 2, 37, '= {');
    const run = node('function', 'run', 'two.js', 2, 16, 2, 35);
    const second = node('constant', 'api', 'two.js', 6, 8, 6, 38, '= {');
    const stop = node('function', 'stop', 'two.js', 6, 16, 6, 36);
    const context = contextOf(new Map([['two.js', { text, nodes: [first, run, second, stop] }]]));
    expect(member(first, 'run', context)).toBe(run.id);
    expect(member(second, 'stop', context)).toBe(stop.id);
    expect(member(second, 'run', context)).toBeNull();
    expect(member(first, 'stop', context)).toBeNull();
  });

  it('reads each of two holders on one line from its own columns', () => {
    const text = 'export const a = { one() { return 1; } }, b = { one() { return 2; }, two: f };\nfunction f() {}\n';
    const a = node('constant', 'a', 'ab.js', 1, 13, 1, 40, '= {');
    const aOne = node('function', 'one', 'ab.js', 1, 19, 1, 38);
    const b = node('constant', 'b', 'ab.js', 1, 42, 1, 77, '= {');
    const bOne = node('function', 'one', 'ab.js', 1, 48, 1, 67);
    const f = node('function', 'f', 'ab.js', 2, 0, 2, 15);
    const context = contextOf(new Map([['ab.js', { text, nodes: [a, aOne, b, bOne, f] }]]));
    expect(member(b, 'one', context)).toBe(bOne.id);
    expect(member(a, 'one', context)).toBe(aOne.id);
    expect(objectLiteralMemberBinding(b, 'two', context)).toBe('f');
    expect(objectLiteralMemberBinding(a, 'two', context)).toBeNull();
    expect(resolveObjectLiteralBinding(b, 'two', refTo('two'), context)?.targetNodeId).toBe(f.id);
    expect(resolveObjectLiteralBinding(a, 'two', refTo('two'), context)).toBeNull();
    clearNameMatcherMemos(context);
    expect(member(b, 'one', context)).toBe(bOne.id);
  });
});

// ---------------------------------------------------------------------------------------------
// An index of a large bundle-shaped file
// ---------------------------------------------------------------------------------------------

/** The holders whose decisions are pinned, and calls through each. */
const PINNED = `function load(x) { return x; }
function save(x) { return x; }
export const last = {
  run() { return 1; },
  run: function () { return 2; },
  run: () => 3,
};
export const spreadBefore = { ...last, run() { return 4; } };
export const spreadAfter = { run() { return 5; }, ...last };
export const computedBefore = { ['x' + 1]: 1, run() { return 6; } };
export const computedAfter = { run() { return 7; }, [Symbol.iterator]() {} };
export const nested = {
  inner: { deep() { return 8; } },
  deep: 9,
};
export const words = {
  // gone() is a comment
  label: 'gone() in a string',
  real() { return 11; },
};
export const helpers = {
  outer() {
    function inside() { return 12; }
    return inside();
  },
};
export const kinds = { value: 1, fn() {} };
export const a = { one() { return 1; } }, b = { one() { return 2; }, two: load }, c = { save, keep: save };
export function pinned() {
  last.run(); spreadBefore.run(); spreadAfter.run(); computedBefore.run(); computedAfter.run();
  nested.deep(); words.gone(); words.real(); helpers.inside(); kinds.value(); kinds.fn();
  a.one(); b.one(); b.two(1); c.save(1); c.keep(1);
}
`;

describe('a bundle of object literals indexes in the time its size asks for', () => {
  let dir: string | null = null;
  let cg: CodeGraph | null = null;
  afterEach(() => {
    cg?.close();
    cg = null;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  /** Four holders in one `var`, a member a line, each member calling a member of another holder. */
  function bundle(bytes: number): { text: string; count: number } {
    const count = Math.max(8, Math.floor(bytes / 50));
    const per = Math.ceil(count / 4);
    const name = (i: number): string => `m${i}`;
    const holder = (i: number): string => 'JABC'[Math.floor(i / per)]!;
    const memberText = (i: number): string => { const j = (i * 13 + 1) % count; return `${name(i)}:function ${name(i)}(a){return ${holder(j)}.${name(j)}(a)},\n`; };
    const holders = [...'JABC'].map((h, k) =>
      `${h}={${Array.from({ length: Math.max(0, Math.min(per, count - k * per)) }, (_, x) => memberText(k * per + x)).join('')}z:0}`);
    return { text: `${PINNED}(function dartProgram(){var ${holders.join(',')}\nA.${name(per)}(0)})()\n`, count };
  }

  async function index(text: string): Promise<number> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-large-object-literals-'));
    fs.mkdirSync(path.join(dir, 'web'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"big"}\n');
    fs.writeFileSync(path.join(dir, 'web', 'main.dart.js'), text);
    cg = await CodeGraph.init(dir);
    const started = Date.now();
    await cg.indexAll();
    return Date.now() - started;
  }

  /** What `pinned()` calls, as `name@line` of each target, sorted. */
  const pinnedCalls = (): string[] => {
    const from = cg!.getNodesInFile('web/main.dart.js').find((n) => n.name === 'pinned')!;
    return cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)).map((n) => `${n?.name}@${n?.startLine}:${n?.startColumn}`).sort();
  };

  it('links each call to the member it names, and the pinned decisions as in a small file', async () => {
    await index(bundle(0).text);
    const small = pinnedCalls();
    // The decisions, read off the engine before the change: the last `run` (an arrow, line 6);
    // spreadBefore's own; nothing through a spread or computed key after it, a value, a nested
    // literal's member, a word, a helper; a's and b's own `one`; bindings to load and save.
    expect(small).toEqual([
      'fn@27:33', 'load@1:0', 'one@28:19', 'one@28:48', 'real@19:2', 'run@10:46', 'run@6:7', 'run@8:39', 'save@2:0', 'save@2:0',
    ]);
    cg!.close();
    cg = null;
    fs.rmSync(dir!, { recursive: true, force: true });

    const { text, count } = bundle(2.5 * 1024 * 1024);
    // About ten seconds here; minutes before the change.
    expect(await index(text)).toBeLessThan(120_000);
    expect(pinnedCalls()).toEqual(small);
    const nodes = cg!.getNodesInFile('web/main.dart.js');
    const per = Math.ceil(count / 4);
    for (const i of [0, 1, per - 1, per, Math.floor(count / 2), count - 2]) {
      const from = nodes.find((n) => n.name === `m${i}` && n.kind === 'function')!;
      const j = (i * 13 + 1) % count;
      const to = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)?.name);
      expect(to, `m${i}`).toEqual([`m${j}`]);
    }
  }, 400_000);
});
