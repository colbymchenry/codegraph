/**
 * An F# file as its builds read it.
 *
 * `#if` gives a file two texts where it stands: the compiler reads one branch
 * and never the other, and the two need not make sense side by side — one
 * `let` head per branch over a shared body, a base class per target. A parse of
 * the file as written holds both and loses what surrounds them.
 *
 * A reading is the file with one branch of each `#if` in place: the other
 * branch and the directive lines are blank, so every position is the file's
 * own. The readings together hold every branch at least once.
 */

import { fsharpDirectives } from '../fsharp-lexer';

/** A row of the file, from 0. */
type Row = number;

/**
 * What an `#if` asks of the symbols a build defines (F# language specification, "Conditional Compilation").
 * `unread` where the line does not show it whole: which builds meet it is not known.
 */
export type BuildCondition =
  | { is: 'defined'; symbol: string }
  | { is: 'not'; of: BuildCondition }
  | { is: 'both' | 'either'; left: BuildCondition; right: BuildCondition }
  | { is: 'unread' };

/** A `#if`, `#else` or `#endif` line. */
export type Directive = { kind: 'if'; row: Row; asks: BuildCondition } | { kind: 'else' | 'endif'; row: Row };

const isSymbolStart = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
const isSymbolPart = (ch: string): boolean => isSymbolStart(ch) || (ch >= '0' && ch <= '9');

/** The condition written on an `#if` line after the `#if`: symbols, `!`, `&&`, `||` and parentheses, up to a `//`. */
export function buildConditionOf(line: string): BuildCondition {
  const tokens: string[] = [];
  for (let i = 0; i < line.length;) {
    const ch = line[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
    } else if (ch === '/' && line[i + 1] === '/') {
      break;
    } else if (isSymbolStart(ch)) {
      let end = i + 1;
      while (end < line.length && isSymbolPart(line[end]!)) end++;
      tokens.push(line.slice(i, end));
      i = end;
    } else if ((ch === '&' || ch === '|') && line[i + 1] === ch) {
      tokens.push(ch + ch);
      i += 2;
    } else if (ch === '!' || ch === '(' || ch === ')') {
      tokens.push(ch);
      i++;
    } else {
      return { is: 'unread' };
    }
  }
  let at = 0;
  const operand = (): BuildCondition | null => {
    const token = tokens[at];
    if (token === undefined) return null;
    at++;
    if (token === '!') {
      const of = operand();
      return of ? { is: 'not', of } : null;
    }
    if (token === '(') {
      const inner = either();
      return inner && tokens[at++] === ')' ? inner : null;
    }
    return isSymbolStart(token.charAt(0)) ? { is: 'defined', symbol: token } : null;
  };
  /** One or more of `part`, with `token` between them. */
  const joined = (part: () => BuildCondition | null, token: string, is: 'both' | 'either'): BuildCondition | null => {
    let left = part();
    while (left && tokens[at] === token) {
      at++;
      const right = part();
      left = right ? { is, left, right } : null;
    }
    return left;
  };
  const either = (): BuildCondition | null => joined(() => joined(operand, '&&', 'both'), '||', 'either');
  const whole = either();
  return whole && at === tokens.length ? whole : { is: 'unread' };
}

/**
 * Whether some build meets each of `met` and, of each list in `unmet`, not all of it: a list of none is met by
 * every build. A condition that is not read is met by some builds and not by others, whatever the rest are.
 */
export function someBuildMeets(met: readonly BuildCondition[], unmet: readonly (readonly BuildCondition[])[] = []): boolean {
  if (unmet.some((list) => list.length === 0)) return false;
  if (met.length === 0 && unmet.length === 0) return true;
  const symbols = new Map<string, number>();
  const unread = new Map<BuildCondition, number>();
  const count = (): number => symbols.size + unread.size;
  const note = (condition: BuildCondition): void => {
    switch (condition.is) {
      case 'defined': if (!symbols.has(condition.symbol)) symbols.set(condition.symbol, count()); return;
      case 'unread': unread.set(condition, count()); return;
      case 'not': return note(condition.of);
      case 'both': case 'either': note(condition.left); return note(condition.right);
    }
  };
  for (const condition of met) note(condition);
  for (const list of unmet) for (const condition of list) note(condition);
  // More symbols than are worth trying every build of: nothing is ruled out.
  if (count() > 16) return true;
  const holds = (condition: BuildCondition, build: number): boolean => {
    switch (condition.is) {
      case 'defined': return (build >> symbols.get(condition.symbol)!) % 2 === 1;
      case 'unread': return (build >> unread.get(condition)!) % 2 === 1;
      case 'not': return !holds(condition.of, build);
      case 'both': return holds(condition.left, build) && holds(condition.right, build);
      case 'either': return holds(condition.left, build) || holds(condition.right, build);
    }
  };
  for (let build = 0; build < 2 ** count(); build++) {
    if (met.every((condition) => holds(condition, build)) && unmet.every((list) => !list.every((condition) => holds(condition, build)))) return true;
  }
  return false;
}

/** Which of an `#if`'s two texts: the one after `#if`, or the one after `#else`. */
type Side = 'first' | 'second';

/** One `#if` of a file with what closes it. */
export interface Branching {
  /** The `#if` line. */
  opens: Row;
  /** What it asks of a build for its first text to be the one read. */
  asks: BuildCondition;
  /** The `#else` line, where it has one. */
  alternative: Row | null;
  /** The `#endif` line; the row after the file's last where nothing closes it. */
  closes: Row;
  /** The branch of another `#if` it is written in. */
  within: { branching: Branching; side: Side } | null;
}

/** The side of each `#if` a reading has in place. */
export type Reading = ReadonlyMap<Branching, Side>;

/** The `#if`, `#else` and `#endif` lines of `source`, in file order; `lineStarts` is where each of its rows starts. */
export function directivesOf(source: string, lineStarts: readonly number[]): Directive[] {
  let row = 0;
  return fsharpDirectives(source).map(({ kind, at }): Directive => {
    while (row + 1 < lineStarts.length && lineStarts[row + 1]! <= at) row++;
    if (kind !== 'if') return { kind, row };
    const end = row + 1 < lineStarts.length ? lineStarts[row + 1]! : source.length;
    return { kind, row, asks: buildConditionOf(source.slice(at + '#if'.length, end)) };
  });
}

/**
 * The `#if`s `directives` open, outermost first where they nest, in a file of
 * `rows` rows. An `#else` or `#endif` that no `#if` is open for, and a second
 * `#else` of one, close nothing.
 */
export function branchingsOf(directives: readonly Directive[], rows: number): Branching[] {
  const all: Branching[] = [];
  const open: Branching[] = [];
  for (const directive of directives) {
    const { kind, row } = directive;
    const current = open[open.length - 1];
    if (directive.kind === 'if') {
      const branching: Branching = {
        opens: row,
        asks: directive.asks,
        alternative: null,
        closes: rows,
        within: current ? { branching: current, side: current.alternative === null ? 'first' : 'second' } : null,
      };
      all.push(branching);
      open.push(branching);
    } else if (!current) {
      continue;
    } else if (kind === 'else') {
      if (current.alternative === null) current.alternative = row;
    } else {
      current.closes = row;
      open.pop();
    }
  }
  return all;
}

/**
 * Readings that between them have every branch in place once: the first holds
 * the first branch of every `#if`, and each one after it a branch that none
 * before had — an `#else`, or what is written inside one.
 */
export function readingsOf(branchings: readonly Branching[]): Reading[] {
  const seen = new Set<string>();
  const key = (b: Branching, side: Side): string => `${b.opens}:${side}`;
  const inside = new Map<string, Branching[]>();
  for (const b of branchings) {
    if (!b.within) continue;
    const k = key(b.within.branching, b.within.side);
    const held = inside.get(k);
    if (held) held.push(b);
    else inside.set(k, [b]);
  }
  const has = (b: Branching, side: Side): boolean => side === 'first' || b.alternative !== null;
  const needs = (b: Branching, side: Side): boolean =>
    has(b, side) && (!seen.has(key(b, side)) || (inside.get(key(b, side)) ?? []).some((c) => needs(c, 'first') || needs(c, 'second')));

  const readings: Reading[] = [];
  do {
    const reading = new Map<Branching, Side>();
    for (const b of branchings) reading.set(b, needs(b, 'first') || !needs(b, 'second') ? 'first' : 'second');
    for (const b of branchings) if (isInPlace(b, reading)) seen.add(key(b, reading.get(b)!));
    readings.push(reading);
  } while (branchings.some((b) => needs(b, 'first') || needs(b, 'second')));
  return readings;
}

/** Whether `reading` has `branching` itself in place: every `#if` around it has the branch it is written in. */
function isInPlace(branching: Branching, reading: Reading): boolean {
  for (let w = branching.within; w; w = w.branching.within) {
    if (reading.get(w.branching) !== w.side) return false;
  }
  return true;
}

/**
 * `source` as `reading` has it: the rows of `directives` and of every branch
 * not in place are blank, and nothing moves. `lineStarts` is where each row of
 * `source` starts.
 */
export function textOf(source: string, lineStarts: readonly number[], directives: readonly Directive[], branchings: readonly Branching[], reading: Reading): string {
  const blank = new Uint8Array(lineStarts.length);
  for (const { row } of directives) blank[row] = 1;
  for (const b of branchings) {
    const side = reading.get(b) ?? 'first';
    const [from, to] = side === 'first' ? [b.alternative ?? b.closes, b.closes] : [b.opens, b.alternative ?? b.closes];
    for (let row = from; row < to && row < blank.length; row++) blank[row] = 1;
  }
  const parts: string[] = [];
  let kept = 0;
  for (let row = 0; row < lineStarts.length; row++) {
    if (!blank[row]) continue;
    const start = lineStarts[row]!;
    const next = row + 1 < lineStarts.length ? lineStarts[row + 1]! : source.length;
    let end = next;
    while (end > start && (source.charCodeAt(end - 1) === 10 || source.charCodeAt(end - 1) === 13)) end--;
    parts.push(source.slice(kept, start), ' '.repeat(end - start));
    kept = end;
  }
  parts.push(source.slice(kept));
  return parts.join('');
}

/** Where each row of `source` starts. */
export function lineStartsOf(source: string): number[] {
  const starts = [0];
  for (let at = source.indexOf('\n'); at !== -1; at = source.indexOf('\n', at + 1)) starts.push(at + 1);
  return starts;
}

/** The readings of a file, with what they were read from. */
interface Read {
  /** The file as each reading has it; the file itself where it has no `#if`. */
  texts: string[];
  branchings: Branching[];
}

function read(source: string): Read {
  const lineStarts = lineStartsOf(source);
  const directives = directivesOf(source, lineStarts);
  if (directives.length === 0) return { texts: [source], branchings: [] };
  const branchings = branchingsOf(directives, lineStarts.length);
  return { texts: readingsOf(branchings).map((reading) => textOf(source, lineStarts, directives, branchings, reading)), branchings };
}

/** `source` with the first branch of every `#if` in place: what the grammar is given first. */
export function firstReadingOf(source: string): string {
  return source.includes('#if') ? read(source).texts[0]! : source;
}

/** An `#if` by the lines of its directives: `otherwise` is its `#else`, or its `#endif` where it has none. */
export interface Conditional {
  start: number;
  otherwise: number;
  end: number;
  /** What a build is to meet to have what is written before `otherwise`; one that does not has what is after it. */
  asks: BuildCondition;
}

/** `source` as each reading after the first has it, and its `#if`s. */
export function laterReadingsOf(source: string): { texts: string[]; conditionals: Conditional[] } {
  if (!source.includes('#if')) return { texts: [], conditionals: [] };
  const { texts, branchings } = read(source);
  const conditionals = branchings.map((b): Conditional => ({ start: b.opens + 1, otherwise: (b.alternative ?? b.closes) + 1, end: b.closes + 1, asks: b.asks }));
  return { texts: texts.slice(1), conditionals };
}

/** A file's `#if`s in the order they open, each with the one it is written in. */
export interface ConditionalsByLine {
  all: readonly Conditional[];
  /** Per `#if`, the index of the one around it; -1 for one that is in none. */
  around: readonly number[];
}

export function conditionalsByLine(conditionals: readonly Conditional[]): ConditionalsByLine {
  const all = [...conditionals].sort((a, b) => a.start - b.start);
  const around: number[] = [];
  const open: number[] = [];
  all.forEach((conditional, i) => {
    while (open.length > 0 && all[open[open.length - 1]!]!.end < conditional.start) open.pop();
    around.push(open.length > 0 ? open[open.length - 1]! : -1);
    open.push(i);
  });
  return { all, around };
}

/** Lines of a file, the first and the last of them. */
export interface Lines {
  from: number;
  to: number;
}

/** How many of `items` are before a place, all of which are the first ones. */
export function countBefore<T>(items: readonly T[], isBefore: (item: T) => boolean): number {
  let [low, high] = [0, items.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isBefore(items[middle]!)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * What a build is to meet to have `lines`: of each `#if` they are written in one branch of, what it asks, or the
 * opposite in the branch after its `#else`.
 */
export function buildConditionsOver({ all, around }: ConditionalsByLine, { from, to }: Lines): BuildCondition[] {
  if (all.length === 0) return [];
  // The last `#if` that opens above the lines: each one they are in is that one, or one around it.
  const conditions: BuildCondition[] = [];
  for (let i = countBefore(all, ({ start }) => start < from) - 1; i >= 0; i = around[i]!) {
    const { otherwise, end, asks } = all[i]!;
    if (to < otherwise) conditions.push(asks);
    else if (otherwise < from && to < end) conditions.push({ is: 'not', of: asks });
  }
  return conditions;
}
