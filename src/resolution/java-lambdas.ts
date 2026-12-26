/**
 * The lambdas of a Java file whose parameters are written without a type and
 * are elements of a collection: `validators.forEach(v -> …)`,
 * `users.stream().filter(u -> …).map(u -> …)`.
 *
 * One pass over the file finds every one of them with the text it covers, and
 * every local and parameter with its written type, so a call inside a lambda
 * finds both by position. Reading back through the method for each lambda
 * costs a method of some thousand of them all of its lines each time.
 */

/** A lambda passed as an argument, for one of its untyped parameters. */
export interface JavaLambda {
  /** Offsets of the body: from just past `->` to the `,` or `)` that ends the argument. */
  start: number;
  end: number;
  /** Where the lambda is written, 1-based line and offset. */
  line: number;
  /**
   * The name the elements are held in, `validators` of
   * `this.validators.stream().filter(v -> …)`; null when the parameter is not
   * known to be an element of a named collection.
   */
  root: string | null;
  /** Was the name written as `this.validators`? */
  onThis: boolean;
}

export interface JavaLambdas {
  lineStarts: number[];
  /** By parameter name, in the order they are written. */
  byName: Map<string, JavaLambda[]>;
  /** The declarations of each name, `List<Foo> foos`, in the order they are written. */
  declared: Map<string, Array<{ at: number; written: string }>>;
}

/** Methods of a collection or a stream that hand one element to their lambda. */
const TAKES_ELEMENT: ReadonlySet<string> = new Set([
  'forEach', 'forEachOrdered', 'removeIf', 'replaceAll', 'filter', 'peek', 'takeWhile', 'dropWhile',
  'map', 'mapToInt', 'mapToLong', 'mapToDouble', 'flatMap', 'flatMapToInt', 'flatMapToLong', 'flatMapToDouble',
  'anyMatch', 'allMatch', 'noneMatch',
]);

/** And those that hand it two. */
const TAKES_TWO_ELEMENTS: ReadonlySet<string> = new Set(['sort', 'sorted', 'min', 'max']);

/** Methods that answer with a collection or a stream of the same elements. */
const KEEPS_ELEMENT: ReadonlySet<string> = new Set([
  'stream', 'parallelStream', 'parallel', 'sequential', 'unordered', 'onClose', 'toList', 'subList', 'reversed',
  'filter', 'peek', 'takeWhile', 'dropWhile', 'sorted', 'distinct', 'limit', 'skip',
]);

/** Calls read back from a lambda before giving up, so a long chain costs what a short one does. */
const MAX_CHAIN = 32;

const NOT_CODE = /"""[\s\S]*?(?:"""|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isWord = (c: string | undefined): boolean => c !== undefined && /[\w$]/.test(c);

/** Every lambda of `lines` with untyped parameters that is an argument of a call. */
export function scanJavaLambdas(lines: readonly string[]): JavaLambdas {
  const lineStarts: number[] = [];
  let length = 0;
  for (const line of lines) {
    lineStarts.push(length);
    length += line.length + 1;
  }
  const byName = new Map<string, JavaLambda[]>();
  const declared: JavaLambdas['declared'] = new Map();
  if (!lines.some((line) => line.includes('->'))) return { lineStarts, byName, declared };

  // Same offsets, with nothing in a string or a comment left to read as code.
  const code = lines.join('\n').replace(NOT_CODE, (m) => (m[0] === '/' ? ' ' : '"').repeat(m.length));
  const stack: Array<{ at: number; char: string; commas: number; lambdas: JavaLambda[] }> = [];
  const openedAt = new Map<number, number>();
  let line = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === '(' || c === '[' || c === '{') {
      stack.push({ at: i, char: c, commas: 0, lambdas: [] });
    } else if (c === ')' || c === ']' || c === '}') {
      const top = stack.pop();
      if (!top) continue;
      for (const lambda of top.lambdas) lambda.end = i;
      if (c === ')') openedAt.set(i, top.at);
    } else if (c === ',') {
      const top = stack[stack.length - 1];
      if (!top) continue;
      top.commas++;
      for (const lambda of top.lambdas) lambda.end = i;
      top.lambdas = [];
    } else if (c === '-' && code[i + 1] === '>') {
      const top = stack[stack.length - 1];
      if (top?.char !== '(') continue;
      const names = parametersBefore(code, i);
      if (!names) continue;
      while (line + 1 < lineStarts.length && lineStarts[line + 1]! <= i) line++;
      const from = top.commas === 0 && top.lambdas.length === 0 ? elementsOf(code, top.at, openedAt, names.length) : null;
      for (const name of names) {
        const lambda: JavaLambda = { start: i + 2, end: code.length, line: line + 1, root: from?.root ?? null, onThis: from?.onThis ?? false };
        top.lambdas.push(lambda);
        const same = byName.get(name);
        if (same) same.push(lambda);
        else byName.set(name, [lambda]);
      }
    }
  }
  // A name after a type, before what ends a declarator: `T name =`, `(T name, T name)`, `for (T name : …)`.
  for (const m of code.matchAll(/(?<=[\w$>\].])\s+([A-Za-z_$][\w$]*)(?=\s*[=;,):])/g)) {
    const written = typeEndingAt(code, m.index);
    if (!written) continue;
    const declaration = { at: m.index, written };
    const same = declared.get(m[1]!);
    if (same) same.push(declaration);
    else declared.set(m[1]!, [declaration]);
  }
  return { lineStarts, byName, declared };
}

/** How far back a type is read: past it, the text is no type. */
const MAX_TYPE = 400;

/** The type written up to `end`, type arguments and array markers with it; null for a word that is none (`return`, `implements`). */
function typeEndingAt(code: string, end: number): string | null {
  const least = Math.max(0, end - MAX_TYPE);
  let at = end;
  while (at > least && /[\s[\].]/.test(code[at - 1]!)) at--;
  if (code[at - 1] === '>') {
    let depth = 0;
    do {
      const c = code[--at]!;
      if (c === '>') depth++;
      else if (c === '<') depth--;
      else if (!/[\w$.,?&@\s[\]]/.test(c)) return null;
    } while (depth > 0 && at > least);
    if (depth > 0) return null;
    while (at > least && isSpace(code[at - 1])) at--;
  }
  while (at > least && (isWord(code[at - 1]) || code[at - 1] === '.')) at--;
  const written = code.slice(at, end).trim();
  return /^(?:[A-Za-z_$][\w$]*\.)*[A-Z]|^(?:var|boolean|byte|char|short|int|long|float|double)\b/.test(written) ? written : null;
}

/** The type of the local or parameter `name` declared nearest above `offset`, from `line` (1-based) on. */
export function javaLocalWrittenAt(lambdas: JavaLambdas, name: string, line: number, offset: number): string | undefined {
  const last = lastUpTo(lambdas.declared.get(name), (d) => d.at, offset);
  return last && last.at >= (lambdas.lineStarts[line - 1] ?? 0) ? last.written : undefined;
}

/** The last of `items`, which are in order, that is at or before `offset`. */
function lastUpTo<T>(items: readonly T[] | undefined, at: (item: T) => number, offset: number): T | undefined {
  let low = 0;
  let high = items?.length ?? 0;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (at(items![mid]!) <= offset) low = mid + 1;
    else high = mid;
  }
  return items?.[low - 1];
}

/** The innermost lambda around `offset` with a parameter `name`. */
export function javaLambdaAt(lambdas: JavaLambdas, name: string, offset: number): JavaLambda | undefined {
  // A name is bound once at a time in a method, so the lambdas of one name seldom nest.
  const last = lastUpTo(lambdas.byName.get(name), (lambda) => lambda.start, offset);
  return last && offset < last.end ? last : undefined;
}

/** The untyped parameters written before the `->` at `arrow`: `v`, `(v)`, `(a, b)`. */
function parametersBefore(code: string, arrow: number): string[] | null {
  const before = code.slice(Math.max(0, arrow - 200), arrow);
  const m = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*$/.exec(before) ??
    /\(\s*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\s*\)\s*$/.exec(before);
  return m ? m[1]!.split(',').map((name) => name.trim()) : null;
}

/** The collection whose elements the call opening at `open` hands a lambda of `count` parameters; null when none is named. */
function elementsOf(code: string, open: number, openedAt: ReadonlyMap<number, number>, count: number): { root: string; onThis: boolean } | null {
  let at = open;
  const skipSpace = (): void => { while (isSpace(code[at - 1])) at--; };
  const word = (): string => {
    const end = at;
    while (isWord(code[at - 1])) at--;
    return code.slice(at, end);
  };
  skipSpace();
  if (!(count === 1 ? TAKES_ELEMENT : count === 2 ? TAKES_TWO_ELEMENTS : null)?.has(word())) return null;
  for (let calls = 0; calls < MAX_CHAIN; calls++) {
    skipSpace();
    if (code[at - 1] !== '.') return null;
    at--;
    skipSpace();
    if (code[at - 1] !== ')') {
      const root = word();
      if (!/^[A-Za-z_$]/.test(root)) return null;
      skipSpace();
      if (code[at - 1] !== '.') return { root, onThis: false };
      at--;
      skipSpace();
      if (word() !== 'this') return null;
      skipSpace();
      return code[at - 1] === '.' ? null : { root, onThis: true };
    }
    const opened = openedAt.get(at - 1);
    if (opened === undefined) return null;
    at = opened;
    skipSpace();
    if (!KEEPS_ELEMENT.has(word())) return null;
  }
  return null;
}
