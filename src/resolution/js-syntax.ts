/**
 * What a TypeScript or JavaScript file declares and where: its tokens, its
 * scopes, and the classes, interfaces, functions and types written in it.
 *
 * Resolution has no syntax tree (the parser's is gone once a file is
 * extracted), and a receiver's type is a matter of scope and of declarations:
 * which `c` a callback's `c` is, what `HonoRequest` a getter returns. This
 * reads both from the source, once per file and in one pass, for
 * js-receiver-types.ts. It is no checker: what it can't read it leaves out,
 * and a file whose brackets don't balance is not read at all.
 *
 * Every position here is a token's index. `mate` pairs brackets, and `around`
 * gives the bracket a token stands in, so nothing looks for either by
 * scanning.
 */
import { Names, exactly, TokenBuffers } from './token-buffers';

/** Token kinds. A template literal and a JSX element are a pair of brackets around the code inside them. */
export const TK_ID = 1;
export const TK_PUNCT = 2;
export const TK_STRING = 3;
export const TK_NUMBER = 4;
export const TK_REGEX = 5;
export const TK_TEMPLATE = 6;
export const TK_JSX = 7;

/** Brackets nested deeper than this are generated code; the file isn't read. */
const MAX_DEPTH = 250;

class Unreadable extends Error {}

/** Words an expression follows: a `/` after one is a regex, a `<` an element. */
const BEFORE_EXPRESSION = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'default', 'extends',
]);

const PUNCTUATION3 = new Set(['...', '===', '!==', '**=', '&&=', '||=', '??=', '<<=']);
const PUNCTUATION2 = new Set(['=>', '?.', '==', '!=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '++', '--', '**', '<=', '>=']);

const isSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029;
const isIdStart = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 36 || c === 95 || c === 35 || (c > 127 && !isSpace(c));
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isIdPart = (c: number): boolean => isIdStart(c) || isDigit(c);

/** A type parameter: its name, and where its constraint and default are written (-1 for none). */
export interface TypeParameter { name: string; bound: number; fallback: number }

export interface Parameter {
  /** Null for a destructuring pattern. */
  name: string | null;
  /** Where the name or the pattern starts. */
  at: number;
  /** Where its type and its default are written, or -1. */
  type: number;
  init: number;
  rest: boolean;
  optional: boolean;
  /** `constructor(private store: Store)`: a field of the class too. */
  field: boolean;
}

/** A function, a method, an arrow, or a signature of one (`body` is -1). */
export interface FunctionInfo {
  /** Where the function's expression or declaration starts. */
  at: number;
  name: string | null;
  typeParameters: TypeParameter[];
  parameters: Parameter[];
  /** Where the return type is written, or -1. */
  returns: number;
  /** The body: a `{`, or an arrow's expression; `end` is the token past it. */
  body: number;
  end: number;
  arrow: boolean;
  async: boolean;
  generator: boolean;
  /** The class it is a member of, and whether it is a static one. */
  owner: ClassInfo | null;
  isStatic: boolean;
  /** A method written in an object literal. */
  inObject: boolean;
}

export interface Member {
  name: string;
  kind: 'method' | 'property' | 'getter' | 'setter';
  /** The name's own token. */
  at: number;
  isStatic: boolean;
  optional: boolean;
  fn: FunctionInfo | null;
  /** A property's type and its value, or -1. */
  type: number;
  init: number;
}

export type MemberTable = Map<string, Member[]>;

/** What an interface's or an object type's braces hold. */
export interface TypeMembers {
  members: MemberTable;
  calls: FunctionInfo[];
  constructs: FunctionInfo[];
  /** The type an index signature gives (`[key: string]: T`), or -1. */
  index: number;
}

export interface ClassInfo extends TypeMembers {
  kind: 'class' | 'interface';
  name: string | null;
  /** The name's token (the keyword's for a class with none): what names the class within its file. */
  at: number;
  open: number;
  close: number;
  typeParameters: TypeParameter[];
  /** A class's `extends` expression, or -1. */
  superclass: number;
  /** The types an interface extends, or a class implements. */
  supertypes: number[];
  abstract: boolean;
}

export interface VariableInfo {
  keyword: string;
  type: number;
  init: number;
  /** `for (const x of xs)`: where `xs` starts. */
  each: number;
  eachOf: boolean;
}

/** One step from a value to what a destructuring pattern takes from it. */
export type PatternStep = { key: string } | { index: number } | { rest: true };

export type BindingKind = 'variable' | 'parameter' | 'function' | 'class' | 'interface' | 'alias' | 'enum' | 'namespace' | 'import' | 'catch';

export interface Binding {
  name: string;
  kind: BindingKind;
  /** The name's token. */
  at: number;
  variable?: VariableInfo;
  path?: PatternStep[];
  /** A default the pattern writes for it (`{ a = make() }`), or -1. */
  fallback?: number;
  /** A parameter's function and index, or a declared function. */
  fn?: FunctionInfo;
  index?: number;
  cls?: ClassInfo;
  /** An alias's type parameters and value. */
  typeParameters?: TypeParameter[];
  type?: number;
  /** A namespace's `{`. */
  body?: number;
}

export interface Scope {
  start: number;
  end: number;
  parent: number;
  names: Names<Binding>;
  /** The function the scope is of, when it is one. */
  fn: FunctionInfo | null;
  /** The class the scope is the body of, when it is one. */
  cls: ClassInfo | null;
}

/** A type as written. `at` is its first token, `end` the token past it. */
export type TypeNode = { at: number; end: number } & (
  | { k: 'name'; name: string; args: TypeNode[] }
  | { k: 'union' | 'intersection'; of: TypeNode[] }
  | { k: 'function'; fn: FunctionInfo; construct: boolean }
  | { k: 'object'; open: number }
  | { k: 'array'; of: TypeNode }
  | { k: 'tuple'; of: TypeNode[]; rest: number }
  | { k: 'index'; object: TypeNode; key: TypeNode }
  | { k: 'typeof'; name: string }
  | { k: 'conditional'; yes: TypeNode; no: TypeNode }
  | { k: 'predicate'; subject: string; type: TypeNode | null; asserts: boolean }
  | { k: 'literal'; text: string | null }
  /** `import('./x').Name`, or the `value` of it, `typeof import('./x')`. */
  | { k: 'import'; source: string | null; name: string; args: TypeNode[]; value?: true }
  | { k: 'unread' }
);

const CONTROL_HEADS = new Set(['if', 'for', 'while', 'switch', 'with', 'catch', 'await']);
const MODIFIERS = new Set(['public', 'private', 'protected', 'static', 'readonly', 'abstract', 'override', 'declare', 'accessor', 'async', 'get', 'set']);
/** Words that are no callee and no value a `(` or an operator follows. */
export const JS_STATEMENT_WORDS = new Set([
  'if', 'for', 'while', 'switch', 'with', 'catch', 'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do',
  'else', 'yield', 'await', 'default', 'extends', 'const', 'let', 'var', 'function', 'class', 'import', 'export', 'try', 'finally', 'break', 'continue',
]);

const TOKENS = new TokenBuffers();

/** Flags of a language variant: `<T>x` is a cast in `.ts`, an element opens with `<` elsewhere. */
export class JsSource {
  readonly kinds: Uint8Array;
  readonly starts: Int32Array;
  readonly ends: Int32Array;
  /** The bracket that pairs with a bracket token, or -1. */
  readonly mate: Int32Array;
  /** The innermost opening bracket a token stands in, or -1. */
  readonly around: Int32Array;
  readonly count: number;
  lineStarts: number[] | Int32Array = [0];

  readonly scopes: Scope[] = [];
  readonly functions: FunctionInfo[] = [];
  /** Classes and interfaces by the token that names them. */
  readonly classes = new Map<number, ClassInfo>();
  /** Every function by the token its expression starts at, and arrows with an expression body by the body's. */
  readonly functionAt = new Map<number, FunctionInfo>();
  readonly arrowBody = new Map<number, FunctionInfo>();
  /** What a value's first token is the value of: a declaration, or a class's property. */
  readonly valueOf = new Map<number, { type: number }>();
  /** What `export { local as other }` renames, by the name other files use. */
  readonly exportedAs = new Map<string, string>();
  /** The value `export default` gives, by its first token, or -1. */
  defaultValue = -1;
  /** The name `export = name` exports, or ''. */
  exportEquals = '';
  private readonly typeNodes = new Map<number, TypeNode>();
  private readonly typeBodies = new Map<number, TypeMembers>();
  private depth = 0;

  /** Null for source whose brackets, strings or elements don't balance. */
  static read(text: string, jsx: boolean): JsSource | null {
    try {
      return new JsSource(text, jsx);
    } catch (error) {
      if (error instanceof Unreadable) return null;
      throw error;
    }
  }

  private constructor(readonly text: string, jsx: boolean) {
    TOKENS.count = 0;
    new Lexer(text, jsx, TOKENS, this.lineStarts as number[]).run();
    const { count } = TOKENS;
    this.count = count;
    this.kinds = TOKENS.kinds.slice(0, count);
    this.starts = TOKENS.starts.slice(0, count);
    this.ends = TOKENS.ends.slice(0, count);
    this.mate = TOKENS.mate.slice(0, count);
    this.around = TOKENS.around.slice(0, count);
    this.scopes.push({ start: -1, end: this.count, parent: -1, names: new Names(), fn: null, cls: null });
    this.walk(0, this.count, 0);
    // By start, as the lookup reads them (a parent's start is never after its child's).
    const order = this.scopes.map((_, i) => i).sort((a, b) => this.scopes[a]!.start - this.scopes[b]!.start || a - b);
    const place = new Int32Array(order.length);
    order.forEach((from, to) => { place[from] = to; });
    const sorted = order.map((i) => this.scopes[i]!);
    for (const scope of sorted) if (scope.parent >= 0) scope.parent = place[scope.parent]!;
    this.scopes.splice(0, this.scopes.length, ...sorted);
    // Give up what the lists took to grow: most of them hold nothing, or one.
    for (const scope of this.scopes) scope.names.trim();
    for (const fn of this.functions) {
      fn.parameters = exactly(fn.parameters);
      fn.typeParameters = exactly(fn.typeParameters);
    }
    this.lineStarts = Int32Array.from(this.lineStarts);
  }

  // ---- Tokens -------------------------------------------------------------

  word(i: number): string {
    return i >= 0 && i < this.count ? this.text.slice(this.starts[i], this.ends[i]) : '';
  }

  is(i: number, text: string): boolean {
    if (i < 0 || i >= this.count) return false;
    const start = this.starts[i]!;
    return this.ends[i]! - start === text.length && this.text.startsWith(text, start) && this.kinds[i]! <= TK_PUNCT;
  }

  isId(i: number): boolean {
    return i >= 0 && i < this.count && this.kinds[i] === TK_ID;
  }

  line(i: number): number {
    return this.lineAt(this.starts[i]!);
  }

  lineAt(offset: number): number {
    let lo = 0, hi = this.lineStarts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.lineStarts[mid]! <= offset) lo = mid; else hi = mid;
    }
    return lo + 1;
  }

  /** The token that starts at or first after an offset. */
  tokenAt(offset: number): number {
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.starts[mid]! < offset) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  /** Whether a line break stands between token `i` and the one before it. */
  newLineBefore(i: number): boolean {
    if (i <= 0 || i >= this.count) return true;
    for (let at = this.ends[i - 1]!; at < this.starts[i]!; at++) {
      const c = this.text.charCodeAt(at);
      if (c === 10 || c === 13) return true;
    }
    return false;
  }

  /** The token past the one at `i`, or past the brackets it opens. */
  next(i: number): number {
    const mate = this.mate[i]!;
    return mate > i ? mate + 1 : i + 1;
  }

  /** The innermost scope a token stands in. */
  scopeAt(i: number): number {
    let lo = 0, hi = this.scopes.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.scopes[mid]!.start <= i) lo = mid; else hi = mid;
    }
    while (lo > 0 && this.scopes[lo]!.end <= i) lo = this.scopes[lo]!.parent;
    return lo;
  }

  /** The bindings of `name` in the innermost scope around `i` that has one `fits` accepts. */
  lookup(name: string, i: number, fits: (b: Binding) => boolean): Binding[] {
    for (let s = this.scopeAt(i); s >= 0; s = this.scopes[s]!.parent) {
      const found = this.scopes[s]!.names.get(name)?.filter(fits);
      if (found && found.length > 0) return found;
    }
    return [];
  }

  /** The string a token spells, or null when it is no string. */
  stringAt(i: number): string | null {
    return i >= 0 && this.kinds[i] === TK_STRING ? this.text.slice(this.starts[i]! + 1, this.ends[i]! - 1) : null;
  }

  /**
   * The JSDoc block right before the declaration a token stands in: before
   * the token, or before what its statement or member starts with.
   */
  docBefore(at: number): string | null {
    for (let i = at; i >= 0 && at - i < 10; i--) {
      const gap = this.text.slice(i > 0 ? this.ends[i - 1] : 0, this.starts[i]);
      const open = gap.lastIndexOf('/**');
      if (open >= 0) return gap.slice(open, gap.indexOf('*/', open));
      if (this.is(i - 1, ';') || this.is(i - 1, '{') || this.is(i - 1, '}') || this.is(i - 1, ',')) break;
    }
    return null;
  }

  // ---- Declarations -------------------------------------------------------

  private enter<T>(fn: () => T): T {
    if (++this.depth > MAX_DEPTH) throw new Unreadable();
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  private scope(start: number, end: number, parent: number, fn: FunctionInfo | null = null, cls: ClassInfo | null = null): number {
    this.scopes.push({ start, end, parent, names: new Names(), fn, cls });
    return this.scopes.length - 1;
  }

  private bind(scope: number, binding: Binding): void {
    this.scopes[scope]!.names.add(binding);
  }

  /** The scope a `var` belongs to: its function's, or the file's. */
  private functionScope(scope: number): number {
    while (scope > 0 && !this.scopes[scope]!.fn) scope = this.scopes[scope]!.parent;
    return scope;
  }

  /** Read the code in `[i, end)` for what it declares. */
  private walk(i: number, end: number, scope: number): void {
    this.enter(() => {
      while (i < end) i = this.step(i, end, scope);
    });
  }

  private step(i: number, end: number, scope: number): number {
    const kind = this.kinds[i]!;
    if (kind === TK_PUNCT || kind === TK_TEMPLATE || kind === TK_JSX) {
      const close = this.mate[i]!;
      if (close <= i) return i + 1;
      if (this.is(i, '(')) {
        const arrow = this.arrowPast(close);
        if (arrow >= 0) return this.functionFrom(this.is(i - 1, 'async') ? i - 1 : i, i, [], scope, { arrow: true, async: this.is(i - 1, 'async') });
        const body = this.methodBodyPast(close);
        if (body >= 0 && this.namesMethod(i - 1)) {
          // A method of an object literal (a class's are read with the class).
          const nameAt = i - 1;
          const before = this.word(nameAt - 1);
          return this.functionFrom(nameAt, i, [], scope, { inObject: true, async: before === 'async' || this.is(nameAt - 2, 'async'), generator: before === '*' });
        }
        const inner = this.is(i - 1, 'for') || (this.is(i - 1, 'await') && this.is(i - 2, 'for'))
          ? this.scope(i, this.statementEnd(close + 1, end), scope)
          : this.is(i - 1, 'catch') ? this.scope(i, this.next(close + 1), scope) : scope;
        if (this.is(i - 1, 'catch')) this.pattern(i + 1, [], (name, at, path) => this.bind(inner, { name, at, kind: 'catch', path }));
        this.walk(i + 1, close, inner);
        if (inner !== scope) {
          const past = this.scopes[inner]!.end;
          this.walk(close + 1, past, inner);
          return past;
        }
        return close + 1;
      }
      const inner = this.is(i, '{') ? this.scope(i, close + 1, scope) : scope;
      this.walk(i + 1, close, inner);
      return close + 1;
    }
    if (kind !== TK_ID) return i + 1;
    if (this.is(i - 1, '.') || this.is(i - 1, '?.')) return i + 1;
    if (this.is(i + 1, '=>')) return this.functionFrom(this.is(i - 1, 'async') ? i - 1 : i, i, [], scope, { arrow: true, async: this.is(i - 1, 'async') });
    const word = this.word(i);
    // A key of an object literal or a member's name is no keyword.
    if (this.is(i + 1, ':') || this.is(i + 1, ',')) return i + 1;
    switch (word) {
      case 'const':
      case 'let':
      case 'var':
        if (word === 'const' && this.is(i + 1, 'enum')) return i + 1;
        return this.declaration(i, end, scope);
      // `using file = open(path);`
      case 'using':
        return this.isId(i + 1) && !this.newLineBefore(i + 1) && (this.is(i + 2, '=') || this.is(i + 2, ':') || this.is(i + 2, 'of')) ? this.declaration(i, end, scope) : i + 1;
      case 'function': {
        let at = i + 1;
        const generator = this.is(at, '*');
        if (generator) at++;
        const named = this.isId(at) ? at : -1;
        if (named >= 0) at++;
        const typeParameters = this.typeParameters(at);
        at = typeParameters.end;
        if (!this.is(at, '(')) return i + 1;
        const isAsync = this.is(i - 1, 'async');
        return this.functionFrom(isAsync ? i - 1 : i, at, typeParameters.list, scope, { generator, async: isAsync, named });
      }
      case 'class':
        return this.classFrom(i, scope);
      case 'interface':
        return this.isId(i + 1) && !this.newLineBefore(i + 1) ? this.interfaceFrom(i, scope) : i + 1;
      case 'type': {
        if (!this.isId(i + 1) || this.newLineBefore(i + 1)) return i + 1;
        const typeParameters = this.typeParameters(i + 2);
        if (!this.is(typeParameters.end, '=')) return i + 1;
        const value = this.typeAt(typeParameters.end + 1);
        this.bind(scope, { name: this.word(i + 1), kind: 'alias', at: i + 1, typeParameters: typeParameters.list, type: value.at });
        return Math.max(value.end, i + 1);
      }
      case 'enum':
        if (!this.isId(i + 1) || !this.is(i + 2, '{')) return i + 1;
        this.bind(scope, { name: this.word(i + 1), kind: 'enum', at: i + 1 });
        return this.next(i + 2);
      case 'namespace':
      case 'module':
        if (!this.isId(i + 1) || this.newLineBefore(i + 1)) return i + 1;
        this.bind(scope, { name: this.word(i + 1), kind: 'namespace', at: i + 1, body: this.is(i + 2, '{') ? i + 2 : -1 });
        return i + 2;
      case 'import':
        return this.importFrom(i, scope);
      case 'export':
        if (this.is(i + 1, 'default')) this.defaultValue = i + 2;
        if (this.is(i + 1, '=') && this.isId(i + 2)) this.exportEquals = this.word(i + 2);
        if (this.is(i + 1, 'type') && this.is(i + 2, '{')) i++;
        // (`export { a as b } from './c'` is the import resolver's to follow.)
        if (this.is(i + 1, '{') && !this.is(this.mate[i + 1]! + 1, 'from')) {
          const close = this.mate[i + 1]!;
          for (let at = i + 2; at < close; at++) {
            if (this.is(at + 1, 'as') && at + 2 < close) {
              this.exportedAs.set(this.word(at + 2), this.word(at));
              at += 2;
            }
          }
          return close + 1;
        }
        return i + 1;
      default: {
        // A generic method of an object literal, `get<T>(key) { … }`.
        if (this.is(i + 1, '<') && !JS_STATEMENT_WORDS.has(word)) {
          const args = this.typeParameters(i + 1);
          if (this.is(args.end, '(') && args.end > i + 1 && this.methodBodyPast(this.mate[args.end]!) >= 0 && (this.is(i - 1, '{') || this.is(i - 1, ',') || this.is(i - 1, 'async'))) {
            return this.functionFrom(i, args.end, args.list, scope, { inObject: true, async: this.is(i - 1, 'async') });
          }
        }
        return i + 1;
      }
    }
  }

  /** Whether the token before a parameter list names a method of an object literal. */
  private namesMethod(i: number): boolean {
    const kind = this.kinds[i];
    if (kind === TK_ID) {
      const word = this.word(i);
      return !JS_STATEMENT_WORDS.has(word) || (!CONTROL_HEADS.has(word) && (this.is(i - 1, '{') || this.is(i - 1, ',')));
    }
    return kind === TK_STRING || kind === TK_NUMBER || this.is(i, ']');
  }

  /** For a list that closes at `close`: where the `=>` after it (past a return type) is, or -1. */
  private arrowPast(close: number): number {
    if (this.is(close + 1, '=>')) return close + 1;
    // (`test ? (a) : b => c` is a conditional.)
    if (!this.is(close + 1, ':') || this.is(this.mate[close]! - 1, '?')) return -1;
    const type = this.typeAt(close + 2);
    return type.k !== 'unread' && this.is(type.end, '=>') ? type.end : -1;
  }

  /** For a list that closes at `close`: where the `{` of a body after it (past a return type) is, or -1. */
  private methodBodyPast(close: number): number {
    if (this.is(close + 1, '{')) return close + 1;
    if (!this.is(close + 1, ':')) return -1;
    const type = this.typeAt(close + 2);
    return type.k !== 'unread' && this.is(type.end, '{') ? type.end : -1;
  }

  /**
   * Read a function whose parameter list (or lone parameter name) is at
   * `list`, and its body. Returns the token past it.
   */
  private functionFrom(
    at: number, list: number, typeParameters: TypeParameter[], scope: number,
    is: { arrow?: boolean; async?: boolean; generator?: boolean; inObject?: boolean; named?: number; owner?: ClassInfo; isStatic?: boolean },
  ): number {
    return this.enter(() => {
      const fn: FunctionInfo = {
        at, name: is.named !== undefined && is.named >= 0 ? this.word(is.named) : null, typeParameters, parameters: [], returns: -1, body: -1, end: -1,
        arrow: !!is.arrow, async: !!is.async, generator: !!is.generator, owner: is.owner ?? null, isStatic: !!is.isStatic, inObject: !!is.inObject,
      };
      // `<T,>(x: T) => …`
      if (fn.arrow && this.is(list, '(') && this.is(list - 1, '>')) {
        const open = this.angleOpen(list - 1);
        if (open >= 0) {
          fn.typeParameters = this.typeParameters(open).list;
          fn.at = this.is(open - 1, 'async') ? open - 1 : open;
          fn.async = this.is(open - 1, 'async');
        }
      }
      const inner = this.scope(list, this.count, scope, fn);
      let past: number;
      if (this.is(list, '(')) {
        const close = this.mate[list]!;
        fn.parameters = this.parameters(list, inner, fn);
        past = close + 1;
        if (this.is(past, ':')) {
          fn.returns = past + 1;
          past = this.typeAt(past + 1).end;
        }
      } else {
        fn.parameters = [{ name: this.word(list), at: list, type: -1, init: -1, rest: false, optional: false, field: false }];
        this.bind(inner, { name: this.word(list), kind: 'parameter', at: list, fn, index: 0, path: [] });
        past = list + 1;
      }
      if (fn.arrow) past++;
      if (this.is(past, '{')) {
        fn.body = past;
        fn.end = this.mate[past]! + 1;
        this.walk(past + 1, fn.end - 1, inner);
      } else if (fn.arrow) {
        fn.body = past;
        fn.end = this.expressionEnd(past);
        this.arrowBody.set(past, fn);
        this.walk(past, fn.end, inner);
      } else {
        fn.end = past;
      }
      this.scopes[inner]!.end = fn.end;
      this.functions.push(fn);
      this.functionAt.set(fn.at, fn);
      if (is.named !== undefined && is.named >= 0) this.bind(this.opensStatement(at) ? scope : inner, { name: fn.name!, kind: 'function', at: is.named, fn });
      return Math.max(fn.end, list + 1);
    });
  }

  /** Whether a declaration can start at `i`: no operator, comma or bracket before it takes it for a value. */
  private opensStatement(i: number): boolean {
    if (i <= 0) return true;
    const before = i - 1;
    const kind = this.kinds[before]!;
    if (kind === TK_ID) return ['export', 'default', 'declare', 'else', 'do', 'abstract'].includes(this.word(before)) || (!JS_STATEMENT_WORDS.has(this.word(before)) && this.newLineBefore(i));
    return kind !== TK_PUNCT || [';', '{', '}', ')'].includes(this.word(before)) || (this.newLineBefore(i) && this.is(before, ']'));
  }

  private parameters(open: number, scope: number, fn: FunctionInfo): Parameter[] {
    const out: Parameter[] = [];
    const close = this.mate[open]!;
    let i = open + 1;
    while (i < close) {
      while (this.is(i, '@')) i = this.decoratorEnd(i);
      let field = false;
      while (this.isId(i) && (MODIFIERS.has(this.word(i))) && (this.isId(i + 1) || this.is(i + 1, '{') || this.is(i + 1, '['))) {
        field = true;
        i++;
      }
      const rest = this.is(i, '...');
      if (rest) i++;
      const p: Parameter = { name: null, at: i, type: -1, init: -1, rest, optional: false, field };
      const index = out.length;
      if (this.isId(i)) {
        p.name = this.word(i);
        if (p.name !== 'this' && scope >= 0) this.bind(scope, { name: p.name, kind: 'parameter', at: i, fn, index, path: [] });
        i++;
      } else if (this.is(i, '{') || this.is(i, '[')) {
        if (scope >= 0) this.pattern(i, [], (name, at, path, fallback) => this.bind(scope, { name, at, kind: 'parameter', fn, index, path, fallback }));
        i = this.next(i);
      } else {
        // Not a parameter list after all, or a shape this doesn't read.
        return out;
      }
      if (this.is(i, '?')) {
        p.optional = true;
        i++;
      }
      if (this.is(i, ':')) {
        p.type = i + 1;
        i = this.typeAt(i + 1).end;
      }
      if (this.is(i, '=')) {
        p.init = i + 1;
        p.optional = true;
        const past = this.expressionEnd(i + 1);
        if (scope >= 0) this.walk(i + 1, past, scope);
        i = past;
      }
      // A `this` parameter is no argument's.
      out.push(p);
      if (!this.is(i, ',')) break;
      i++;
    }
    return out;
  }

  /** The names a destructuring pattern (or a lone name) at `i` binds, each with the way to its value. */
  private pattern(i: number, path: PatternStep[], bind: (name: string, at: number, path: PatternStep[], fallback: number) => void): void {
    this.enter(() => {
      if (this.isId(i)) {
        bind(this.word(i), i, path, -1);
        return;
      }
      const close = this.mate[i]!;
      const object = this.is(i, '{');
      if (!object && !this.is(i, '[')) return;
      let at = i + 1;
      for (let index = 0; at < close; index++) {
        if (this.is(at, ',')) {
          at++;
          continue;
        }
        let step: PatternStep = { index };
        let target = at;
        if (this.is(at, '...')) {
          step = { rest: true };
          target = at + 1;
        } else if (object) {
          const key = this.is(at, '[') ? null : this.stringAt(at) ?? this.word(at);
          const past = this.next(at);
          if (key === null) {
            at = this.toComma(past, close);
            continue;
          }
          step = { key };
          if (this.is(past, ':')) target = past + 1;
        }
        const past = this.next(target);
        const fallback = this.is(past, '=') ? past + 1 : -1;
        if (this.isId(target)) bind(this.word(target), target, [...path, step], fallback);
        else if (this.is(target, '{') || this.is(target, '[')) this.pattern(target, [...path, step], bind);
        at = this.toComma(past, close);
      }
    });
  }

  /** Past the next comma outside every bracket, or `close`. */
  private toComma(i: number, close: number): number {
    while (i < close && !this.is(i, ',')) i = this.next(i);
    return i < close ? i + 1 : close;
  }

  private declaration(keyword: number, end: number, scope: number): number {
    const word = this.word(keyword);
    const into = word === 'var' ? this.functionScope(scope) : scope;
    let i = keyword + 1;
    while (i < end) {
      if (!this.isId(i) && !this.is(i, '{') && !this.is(i, '[')) return Math.max(i, keyword + 1);
      const target = i;
      const info: VariableInfo = { keyword: word, type: -1, init: -1, each: -1, eachOf: false };
      i = this.next(i);
      if (this.is(i, '!')) i++;
      if (this.is(i, ':')) {
        info.type = i + 1;
        i = this.typeAt(i + 1).end;
      }
      if (this.is(i, 'of') || this.is(i, 'in')) {
        info.each = i + 1;
        info.eachOf = this.is(i, 'of');
        i++;
      }
      this.pattern(target, [], (name, at, path, fallback) => this.bind(into, { name, at, kind: 'variable', variable: info, path, fallback }));
      if (!this.is(i, '=')) {
        if (!this.is(i, ',')) return Math.max(i, keyword + 1);
        i++;
        continue;
      }
      info.init = i + 1;
      this.valueOf.set(i + 1, info);
      const past = this.expressionEnd(i + 1);
      this.walk(i + 1, past, scope);
      i = past;
      if (!this.is(i, ',')) return i;
      i++;
    }
    return end;
  }

  private importFrom(i: number, scope: number): number {
    // `import('x')`, `import.meta`
    if (this.is(i + 1, '(') || this.is(i + 1, '.')) return i + 1;
    let at = i + 1;
    const add = (name: number): void => this.bind(scope, { name: this.word(name), kind: 'import', at: name });
    if (this.is(at, 'type') && !this.is(at + 1, 'from') && !this.is(at + 1, ',')) at++;
    while (at < this.count) {
      if (this.kinds[at] === TK_STRING) return at + 1;
      if (this.is(at, '{')) {
        const close = this.mate[at]!;
        for (let k = at + 1; k < close; k++) {
          if (this.isId(k) && (this.is(k + 1, ',') || k + 1 === close)) add(k);
        }
        at = close + 1;
      } else if (this.is(at, '*') && this.is(at + 1, 'as')) {
        add(at + 2);
        at += 3;
      } else if (this.is(at, 'from') && this.kinds[at + 1] === TK_STRING) {
        return at + 2;
      } else if (this.isId(at) && (this.is(at + 1, 'from') || this.is(at + 1, ',') || this.is(at + 1, '='))) {
        add(at);
        at++;
        // `import fs = require('fs')`
        if (this.is(at, '=')) return at + 1;
      } else if (this.is(at, ',')) {
        at++;
      } else {
        return at > i + 1 ? at : i + 1;
      }
    }
    return at;
  }

  // ---- Classes ------------------------------------------------------------

  private decoratorEnd(i: number): number {
    i++;
    if (this.is(i, '(')) return this.next(i);
    while (this.isId(i)) {
      i++;
      if (this.is(i, '<')) i = this.typeArguments(i)?.end ?? i;
      if (this.is(i, '(')) i = this.next(i);
      if (!this.is(i, '.')) break;
      i++;
    }
    return i;
  }

  private classFrom(keyword: number, scope: number): number {
    let i = keyword + 1;
    const named = this.isId(i) && !this.is(i, 'extends') && !this.is(i, 'implements') ? i : -1;
    if (named >= 0) i++;
    const typeParameters = this.typeParameters(i);
    i = typeParameters.end;
    const cls: ClassInfo = {
      kind: 'class', name: named >= 0 ? this.word(named) : null, at: named >= 0 ? named : keyword, open: -1, close: -1,
      typeParameters: typeParameters.list, superclass: -1, supertypes: [], members: new Map(), calls: [], constructs: [], index: -1,
      abstract: this.is(keyword - 1, 'abstract'),
    };
    if (this.is(i, 'extends')) {
      cls.superclass = i + 1;
      i++;
      // The expression goes on to the body's `{`, or to `implements`.
      while (i < this.count && !this.is(i, '{') && !this.is(i, 'implements')) {
        const args = this.is(i, '<') ? this.typeArguments(i) : null;
        i = args ? args.end : this.next(i);
      }
    }
    if (this.is(i, 'implements')) i = this.typeList(i + 1, cls.supertypes);
    if (!this.is(i, '{')) return keyword + 1;
    cls.open = i;
    cls.close = this.mate[i]!;
    this.classes.set(cls.at, cls);
    const inner = this.scope(i, cls.close + 1, scope, null, cls);
    if (named >= 0) this.bind(this.opensStatement(this.is(keyword - 1, 'abstract') ? keyword - 1 : keyword) ? scope : inner, { name: cls.name!, kind: 'class', at: named, cls });
    if (cls.superclass >= 0) this.walk(cls.superclass, i, scope);
    this.enter(() => this.classBody(cls, inner));
    return cls.close + 1;
  }

  private interfaceFrom(keyword: number, scope: number): number {
    const typeParameters = this.typeParameters(keyword + 2);
    let i = typeParameters.end;
    const supertypes: number[] = [];
    if (this.is(i, 'extends')) i = this.typeList(i + 1, supertypes);
    if (!this.is(i, '{')) return keyword + 1;
    const body = this.typeBody(i);
    const cls: ClassInfo = {
      kind: 'interface', name: this.word(keyword + 1), at: keyword + 1, open: i, close: this.mate[i]!,
      typeParameters: typeParameters.list, superclass: -1, supertypes, abstract: true, ...body,
    };
    this.classes.set(cls.at, cls);
    this.bind(scope, { name: cls.name!, kind: 'interface', at: cls.at, cls });
    return cls.close + 1;
  }

  private typeList(i: number, out: number[]): number {
    while (i < this.count) {
      const type = this.typeAt(i, true);
      if (type.end <= i) return i;
      out.push(i);
      i = type.end;
      if (!this.is(i, ',')) return i;
      i++;
    }
    return i;
  }

  private classBody(cls: ClassInfo, scope: number): void {
    let i = cls.open + 1;
    while (i < cls.close) {
      const from = i;
      if (this.is(i, ';') || this.is(i, ',')) {
        i++;
        continue;
      }
      if (this.is(i, '@')) {
        const past = this.decoratorEnd(i);
        this.walk(i, past, scope);
        i = past;
        continue;
      }
      let isStatic = false, isAsync = false, generator = false;
      let accessor: 'getter' | 'setter' | null = null;
      while (this.isId(i) && MODIFIERS.has(this.word(i)) && this.memberFollows(i + 1, cls.close)) {
        const word = this.word(i);
        if (word === 'static') isStatic = true;
        else if (word === 'async') isAsync = true;
        else if (word === 'get') accessor = 'getter';
        else if (word === 'set') accessor = 'setter';
        i++;
      }
      if (this.is(i, '{')) {
        // `static { … }`
        const inner = this.scope(i, this.mate[i]! + 1, scope);
        this.walk(i + 1, this.mate[i]!, inner);
        i = this.next(i);
        continue;
      }
      if (this.is(i, '*')) {
        generator = true;
        i++;
      }
      const at = i;
      const name = this.memberName(at);
      if (name === null) {
        i = Math.max(this.expressionEnd(i), from + 1);
        continue;
      }
      i = this.next(at);
      let optional = false;
      if (this.is(i, '?') || this.is(i, '!')) {
        optional = this.is(i, '?');
        i++;
      }
      const member: Member = { name, kind: accessor ?? 'property', at, isStatic, optional, fn: null, type: -1, init: -1 };
      if (this.is(i, '(') || this.is(i, '<')) {
        const typeParameters = this.typeParameters(i);
        if (this.is(typeParameters.end, '(')) {
          if (!accessor) member.kind = 'method';
          i = this.functionFrom(at, typeParameters.end, typeParameters.list, scope, { async: isAsync, generator, owner: cls, isStatic });
          member.fn = this.functionAt.get(at) ?? null;
          this.addMember(cls.members, member);
          if (name === 'constructor' && member.fn) {
            cls.constructs.push(member.fn);
            for (const p of member.fn.parameters) {
              if (p.field && p.name) this.addMember(cls.members, { name: p.name, kind: 'property', at: p.at, isStatic: false, optional: p.optional, fn: null, type: p.type, init: p.init });
            }
          }
          continue;
        }
      }
      // An index signature, `[key: string]: T;`, gives no name.
      if (this.is(at, '[') && this.is(at + 2, ':')) {
        if (this.is(i, ':')) {
          cls.index = i + 1;
          i = this.typeAt(i + 1).end;
        }
        i = Math.max(i, from + 1);
        continue;
      }
      if (this.is(i, ':')) {
        member.type = i + 1;
        i = this.typeAt(i + 1).end;
      }
      if (this.is(i, '=')) {
        member.init = i + 1;
        this.valueOf.set(i + 1, member);
        const past = this.expressionEnd(i + 1);
        this.walk(i + 1, past, scope);
        i = past;
      }
      this.addMember(cls.members, member);
      i = Math.max(i, from + 1);
    }
  }

  /** Whether what follows a modifier's word is the member it modifies, not the rest of a member named so. */
  private memberFollows(i: number, close: number): boolean {
    if (i >= close) return false;
    const kind = this.kinds[i]!;
    return kind === TK_ID || kind === TK_STRING || kind === TK_NUMBER || this.is(i, '[') || this.is(i, '*') || this.is(i, '{');
  }

  private memberName(i: number): string | null {
    const kind = this.kinds[i];
    if (kind === TK_ID || kind === TK_NUMBER) return this.word(i);
    if (kind === TK_STRING) return this.stringAt(i);
    return this.is(i, '[') ? this.text.slice(this.starts[i], this.ends[this.mate[i]!]).replace(/\s+/g, '') : null;
  }

  private addMember(table: MemberTable, member: Member): void {
    const list = table.get(member.name);
    if (list) list.push(member); else table.set(member.name, [member]);
  }

  /** What the braces of an interface or an object type at `open` hold. */
  typeBody(open: number): TypeMembers {
    const known = this.typeBodies.get(open);
    if (known) return known;
    const body: TypeMembers = { members: new Map(), calls: [], constructs: [], index: -1 };
    this.typeBodies.set(open, body);
    this.enter(() => {
      const close = this.mate[open]!;
      let i = open + 1;
      while (i < close) {
        const from = i;
        if (this.is(i, ';') || this.is(i, ',')) {
          i++;
          continue;
        }
        let accessor: 'getter' | 'setter' | null = null;
        while (this.isId(i) && (this.is(i, 'readonly') || this.is(i, 'get') || this.is(i, 'set')) && this.memberFollows(i + 1, close)) {
          if (this.is(i, 'get')) accessor = 'getter';
          else if (this.is(i, 'set')) accessor = 'setter';
          i++;
        }
        if (this.is(i, '-') || this.is(i, '+')) i++;
        // A call or construct signature.
        const construct = this.is(i, 'new') && (this.is(i + 1, '(') || this.is(i + 1, '<'));
        if (construct) i++;
        if (this.is(i, '(') || this.is(i, '<')) {
          const signature = this.signature(i, i);
          if (!signature) break;
          (construct ? body.constructs : body.calls).push(signature);
          i = signature.end;
          continue;
        }
        const at = i;
        const name = this.memberName(at);
        if (name === null) break;
        i = this.next(at);
        let optional = false;
        if (this.is(i, '?')) {
          optional = true;
          i++;
        } else if (this.is(i, '-') || this.is(i, '+')) {
          i += 2;
        }
        const member: Member = { name, kind: accessor ?? 'property', at, isStatic: false, optional, fn: null, type: -1, init: -1 };
        if (this.is(i, '(') || this.is(i, '<')) {
          const signature = this.signature(at, i);
          if (!signature) break;
          member.fn = signature;
          if (!accessor) member.kind = 'method';
          i = signature.end;
        } else if (this.is(i, ':')) {
          const type = this.typeAt(i + 1);
          if (this.is(at, '[') && (this.is(at + 2, ':') || this.is(at + 2, 'in'))) body.index = i + 1;
          member.type = i + 1;
          i = type.end;
        }
        if (!(this.is(at, '[') && (this.is(at + 2, ':') || this.is(at + 2, 'in')))) this.addMember(body.members, member);
        i = Math.max(i, from + 1);
      }
    });
    return body;
  }

  /** A signature whose type parameters or parameter list is at `i`. */
  private signature(at: number, i: number): FunctionInfo | null {
    const typeParameters = this.typeParameters(i);
    const list = typeParameters.end;
    if (!this.is(list, '(')) return null;
    const fn: FunctionInfo = {
      at, name: null, typeParameters: typeParameters.list, parameters: [], returns: -1, body: -1, end: this.mate[list]! + 1,
      arrow: false, async: false, generator: false, owner: null, isStatic: false, inObject: false,
    };
    fn.parameters = this.parameters(list, -1, fn);
    if (this.is(fn.end, ':')) {
      fn.returns = fn.end + 1;
      fn.end = this.typeAt(fn.end + 1).end;
    }
    return fn;
  }

  // ---- Types --------------------------------------------------------------

  /** `<T extends A = B, U>` at `i`, and the token past it; none when no `<` is there. */
  private typeParameters(i: number): { list: TypeParameter[]; end: number } {
    const list: TypeParameter[] = [];
    if (!this.is(i, '<')) return { list, end: i };
    let at = i + 1;
    while (at < this.count && !this.is(at, '>')) {
      while ((this.is(at, 'const') || this.is(at, 'in') || this.is(at, 'out')) && this.isId(at + 1)) at++;
      if (!this.isId(at)) return { list: [], end: i };
      const p: TypeParameter = { name: this.word(at), bound: -1, fallback: -1 };
      at++;
      if (this.is(at, 'extends')) {
        p.bound = at + 1;
        at = this.typeAt(at + 1).end;
      }
      if (this.is(at, '=')) {
        p.fallback = at + 1;
        at = this.typeAt(at + 1).end;
      }
      list.push(p);
      if (this.is(at, ',')) at++;
      else if (!this.is(at, '>')) return { list: [], end: i };
    }
    return { list, end: at + 1 };
  }

  /** The `<` that opens the type parameters closing at `close`, or -1. */
  private angleOpen(close: number): number {
    let depth = 0;
    for (let i = close; i >= 0 && close - i < 400; i--) {
      if (this.is(i, '>') && !this.is(i - 1, '=')) depth++;
      else if (this.is(i, '<') && --depth === 0) return i;
      else if (this.mate[i]! >= 0 && this.mate[i]! < i) i = this.mate[i]!;
      else if (this.is(i, ';')) return -1;
    }
    return -1;
  }

  /** Where a call's type arguments that close at `close` open, or -1 when that `>` compares. */
  typeArgumentsOpen(close: number): number {
    const open = this.angleOpen(close);
    return open >= 0 && this.typeArguments(open)?.end === close + 1 ? open : -1;
  }

  /** `<A, B>` at `i` when it reads as type arguments, or null. */
  typeArguments(i: number): { args: TypeNode[]; end: number } | null {
    if (!this.is(i, '<')) return null;
    const args: TypeNode[] = [];
    let at = i + 1;
    while (at < this.count) {
      if (this.is(at, '>')) return { args, end: at + 1 };
      const type = this.typeAt(at);
      if (type.k === 'unread' || type.end <= at) return null;
      args.push(type);
      at = type.end;
      if (this.is(at, ',')) at++;
      else if (!this.is(at, '>')) return null;
    }
    return null;
  }

  /** The type written at `i`, read once. `heritage`: in an `extends` or `implements` list, where a `{` opens the body. */
  typeAt(i: number, heritage = false): TypeNode {
    const known = this.typeNodes.get(i);
    if (known) return known;
    const type = this.enter(() => heritage ? this.primaryType(i) : this.readType(i));
    this.typeNodes.set(i, type);
    return type;
  }

  private readType(i: number): TypeNode {
    // `asserts x is T`, `x is T`
    if (this.isId(i) && !this.newLineBefore(i + 1)) {
      const asserts = this.is(i, 'asserts') && this.isId(i + 1) && !this.is(i + 1, 'is');
      const subject = asserts ? i + 1 : i;
      if (this.is(subject + 1, 'is') && !this.newLineBefore(subject + 1)) {
        const type = this.typeAt(subject + 2);
        return { k: 'predicate', at: i, end: type.end, subject: this.word(subject), type, asserts };
      }
      if (asserts) return { k: 'predicate', at: i, end: subject + 1, subject: this.word(subject), type: null, asserts };
    }
    const head = this.unionType(i);
    return head.k !== 'unread' && this.is(head.end, 'extends') ? this.conditional(i, head) : head;
  }

  private conditional(i: number, head: TypeNode): TypeNode {
    const test = this.unionType(head.end + 1);
    if (!this.is(test.end, '?')) return head;
    const yes = this.typeAt(test.end + 1);
    if (!this.is(yes.end, ':')) return head;
    const no = this.typeAt(yes.end + 1);
    return { k: 'conditional', at: i, end: no.end, yes, no };
  }

  private unionType(i: number): TypeNode {
    return this.joined(i, '|', 'union', (at) => this.joined(at, '&', 'intersection', (k) => this.postfixType(k)));
  }

  private joined(i: number, operator: string, k: 'union' | 'intersection', part: (at: number) => TypeNode): TypeNode {
    let at = this.is(i, operator) ? i + 1 : i;
    const of: TypeNode[] = [];
    while (true) {
      const type = part(at);
      of.push(type);
      at = type.end;
      if (type.k === 'unread' || !this.is(at, operator)) break;
      at++;
    }
    return of.length === 1 ? of[0]! : { k, at: i, end: at, of };
  }

  private postfixType(i: number): TypeNode {
    let type = this.primaryType(i);
    while (type.k !== 'unread' && this.is(type.end, '[') && !this.newLineBefore(type.end)) {
      const close = this.mate[type.end]!;
      if (close === type.end + 1) {
        type = { k: 'array', at: i, end: close + 1, of: type };
      } else {
        const key = this.typeAt(type.end + 1);
        type = { k: 'index', at: i, end: close + 1, object: type, key };
      }
    }
    return type;
  }

  private primaryType(i: number): TypeNode {
    const unread: TypeNode = { k: 'unread', at: i, end: i };
    const kind = this.kinds[i];
    if (kind === undefined) return unread;
    if (kind === TK_STRING) return { k: 'literal', at: i, end: i + 1, text: this.stringAt(i) };
    if (kind === TK_NUMBER) return { k: 'literal', at: i, end: i + 1, text: null };
    if (kind === TK_TEMPLATE && this.mate[i]! > i) return { k: 'literal', at: i, end: this.mate[i]! + 1, text: null };
    if (this.is(i, '-')) return { k: 'literal', at: i, end: i + 2, text: null };
    if (this.is(i, '(')) {
      const close = this.mate[i]!;
      if (this.is(close + 1, '=>')) return this.functionType(i, i, false);
      const inner = this.typeAt(i + 1);
      return inner.end === close ? { ...inner, at: i, end: close + 1 } : unread;
    }
    if (this.is(i, '<')) return this.functionType(i, i, false);
    if (this.is(i, '[')) {
      const close = this.mate[i]!;
      const of: TypeNode[] = [];
      let rest = -1;
      for (let at = i + 1; at < close;) {
        if (this.is(at, '...')) {
          rest = of.length;
          at++;
        }
        // A label, `[name: T, other?: U]`.
        if (this.isId(at) && (this.is(at + 1, ':') || (this.is(at + 1, '?') && this.is(at + 2, ':')))) at += this.is(at + 1, ':') ? 2 : 3;
        const type = this.typeAt(at);
        if (type.k === 'unread') return { k: 'unread', at: i, end: close + 1 };
        of.push(type);
        at = this.is(type.end, '?') ? type.end + 1 : type.end;
        if (this.is(at, ',')) at++;
        else if (at < close) return { k: 'unread', at: i, end: close + 1 };
      }
      return { k: 'tuple', at: i, end: close + 1, of, rest };
    }
    if (this.is(i, '{')) return { k: 'object', at: i, end: this.mate[i]! + 1, open: i };
    if (kind !== TK_ID) return unread;
    const word = this.word(i);
    if (word === 'new' || (word === 'abstract' && this.is(i + 1, 'new'))) {
      const list = word === 'new' ? i + 1 : i + 2;
      return this.functionType(i, list, true);
    }
    if ((word === 'keyof' || word === 'unique') && !this.endsType(i + 1)) {
      return { k: 'literal', at: i, end: this.postfixType(i + 1).end, text: null };
    }
    if (word === 'readonly' && !this.endsType(i + 1)) return { ...this.postfixType(i + 1), at: i };
    if (word === 'infer' && this.isId(i + 1)) return { k: 'unread', at: i, end: i + 2 };
    if (word === 'typeof' && this.is(i + 1, 'import') && this.is(i + 2, '(')) {
      const module = this.primaryType(i + 1);
      return module.k === 'import' ? { ...module, at: i, value: true } : unread;
    }
    if (word === 'typeof' && this.isId(i + 1)) {
      let at = i + 2;
      while (this.is(at, '.') && this.isId(at + 1)) at += 2;
      const name = this.text.slice(this.starts[i + 1], this.ends[at - 1]).replace(/\s+/g, '');
      const args = this.is(at, '<') ? this.typeArguments(at) : null;
      return { k: 'typeof', at: i, end: args ? args.end : at, name };
    }
    if (word === 'import' && this.is(i + 1, '(')) {
      const from = this.mate[i + 1]! + 1;
      let at = from;
      while (this.is(at, '.') && this.isId(at + 1)) at += 2;
      const args = this.is(at, '<') ? this.typeArguments(at) : null;
      const name = at > from ? this.text.slice(this.starts[from + 1], this.ends[at - 1]).replace(/\s+/g, '') : '';
      return { k: 'import', source: this.stringAt(i + 2), name, at: i, end: args ? args.end : at, args: args?.args ?? [] };
    }
    if (JS_STATEMENT_WORDS.has(word) && word !== 'of' && word !== 'default') {
      return word === 'void' ? { k: 'name', at: i, end: i + 1, name: word, args: [] } : unread;
    }
    let at = i + 1;
    while (this.is(at, '.') && this.isId(at + 1)) at += 2;
    const name = at === i + 1 ? word : this.text.slice(this.starts[i], this.ends[at - 1]).replace(/\s+/g, '');
    // (On the next line, a `<` opens an interface's next call signature.)
    const args = this.is(at, '<') && !this.newLineBefore(at) ? this.typeArguments(at) : null;
    return { k: 'name', at: i, end: args ? args.end : at, name, args: args?.args ?? [] };
  }

  /** Whether a type ends at `i`, so the word before it is a name rather than an operator on a type. */
  private endsType(i: number): boolean {
    return i >= this.count || [',', ';', ')', ']', '}', '>', '=', '|', '&', ':', '.'].includes(this.word(i));
  }

  private functionType(at: number, i: number, construct: boolean): TypeNode {
    const typeParameters = this.typeParameters(i);
    const list = typeParameters.end;
    if (!this.is(list, '(') || !this.is(this.mate[list]! + 1, '=>')) return { k: 'unread', at, end: at };
    const fn: FunctionInfo = {
      at, name: null, typeParameters: typeParameters.list, parameters: [], returns: this.mate[list]! + 2, body: -1, end: -1,
      arrow: false, async: false, generator: false, owner: null, isStatic: false, inObject: false,
    };
    fn.parameters = this.parameters(list, -1, fn);
    fn.end = this.typeAt(fn.returns).end;
    return { k: 'function', at, end: fn.end, fn, construct };
  }

  // ---- Where expressions and statements end -------------------------------

  /**
   * The token past the expression at `i`: the comma, semicolon or closing
   * bracket after it, or the first token of a line that can't go on with it.
   */
  expressionEnd(i: number): number {
    const from = i;
    while (i < this.count) {
      if (this.mate[i]! >= 0 && this.mate[i]! < i) return i;
      if (this.is(i, ',') || this.is(i, ';')) return i;
      if (i > from && this.newLineBefore(i) && this.startsAnew(i)) return i;
      // A generic arrow's own parameters, `<K extends Pick<A, B>>(key: K) => …`.
      if (this.is(i, '<') && (i === from || this.is(i - 1, 'async') || this.is(i - 1, '(') || this.is(i - 1, '=>'))) {
        const { end, list } = this.typeParameters(i);
        if (list.length > 0 && this.is(end, '(')) {
          i = end;
          continue;
        }
      }
      if (this.is(i, '<') && i > from) {
        const args = this.isId(i - 1) || this.is(i - 1, ')') ? this.typeArguments(i) : null;
        if (args && (this.is(args.end, '(') || this.kinds[args.end] === TK_TEMPLATE)) {
          i = args.end;
          continue;
        }
      }
      // A cast's type may hold a comma: `x as Map<string, number>`.
      if ((this.is(i, 'as') || this.is(i, 'satisfies')) && i > from && !this.newLineBefore(i) && !this.is(i - 1, '.')) {
        const type = this.typeAt(i + 1);
        if (type.k !== 'unread' && type.end > i + 1) {
          i = type.end;
          continue;
        }
      }
      // Past an arrow's own types, `(x): Map<A, B> => …`.
      if (this.is(i, '(')) {
        const arrow = this.arrowPast(this.mate[i]!);
        if (arrow >= 0) {
          i = arrow + 1;
          continue;
        }
      }
      i = this.next(i);
    }
    return i;
  }

  /** Whether a line that starts with token `i` starts a statement, the one before it being complete. */
  private startsAnew(i: number): boolean {
    const before = i - 1;
    const beforeKind = this.kinds[before]!;
    if (beforeKind === TK_PUNCT && !(this.mate[before]! >= 0 && this.mate[before]! < before) && !this.is(before, '++') && !this.is(before, '--') && !this.is(before, '!')) return false;
    if (beforeKind === TK_ID && BEFORE_EXPRESSION.has(this.word(before)) && !this.is(before - 1, '.')) return false;
    const kind = this.kinds[i]!;
    if (kind === TK_ID) return !(this.is(i, 'instanceof') || this.is(i, 'in') || this.is(i, 'as') || this.is(i, 'satisfies'));
    return kind !== TK_PUNCT || this.is(i, '{') || this.is(i, '@') || this.is(i, '}') || this.is(i, '++') || this.is(i, '--');
  }

  /** The token past the statement at `i`, which a `for` head's names reach. */
  private statementEnd(i: number, end: number): number {
    if (this.is(i, '{')) return this.mate[i]! + 1;
    while (i < end) {
      if (this.is(i, ';')) return i + 1;
      if (this.mate[i]! >= 0 && this.mate[i]! < i) return i;
      if (this.is(i, '{') && !this.is(i - 1, '=') && !this.is(i - 1, '(')) return this.mate[i]! + 1;
      i = this.next(i);
      if (i < end && this.newLineBefore(i) && this.startsAnew(i)) return i;
    }
    return i;
  }
}

/** Reads source into tokens: see JsSource. */
class Lexer {
  private at = 0;
  private readonly open: number[] = [];

  constructor(
    private readonly text: string, private readonly jsx: boolean,
    private readonly to: TokenBuffers, private readonly lineStarts: number[],
  ) {}

  run(): void {
    const { text } = this;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) this.lineStarts.push(i + 1);
    if (text.startsWith('#!')) this.at = Math.max(0, text.indexOf('\n'));
    this.code(-1);
    if (this.open.length > 0) throw new Unreadable();
  }

  private push(kind: number, start: number, end: number): number {
    this.at = end;
    return this.to.push(kind, start, end, this.open.length > 0 ? this.open[this.open.length - 1]! : -1);
  }

  private openBracket(kind: number, start: number, end: number): void {
    const i = this.push(kind, start, end);
    this.open.push(i);
    if (this.open.length > MAX_DEPTH * 2) throw new Unreadable();
  }

  private closeBracket(kind: number, start: number, end: number, opens: string): void {
    const from = this.open.pop();
    if (from === undefined || !this.text.startsWith(opens, this.to.starts[from]!)) throw new Unreadable();
    const i = this.push(kind, start, end);
    this.to.mate[i] = from;
    this.to.mate[from] = i;
  }

  /** Whether an expression can start here, after the last token. */
  private expressionNext(): boolean {
    const last = this.to.count - 1;
    if (last < 0) return true;
    const kind = this.to.kinds[last]!;
    if (kind === TK_ID) {
      return BEFORE_EXPRESSION.has(this.text.slice(this.to.starts[last], this.to.ends[last])) && !(last > 0 && this.text[this.to.starts[last - 1]!] === '.' && this.to.ends[last - 1]! - this.to.starts[last - 1]! === 1);
    }
    if (kind !== TK_PUNCT) return false;
    const c = this.text[this.to.starts[last]!]!;
    const size = this.to.ends[last]! - this.to.starts[last]!;
    // `if (x) /re/.test(y)`: after a statement's head, not a value.
    if (c === ')') return /^(?:if|while|for|with)$/.test(this.textOf(this.to.mate[last]! - 1));
    if (c === ']' || c === '}') return false;
    // `a! / b`: the `!` of a value written right after it.
    if (c === '!' && size === 1 && last > 0 && this.to.ends[last - 1] === this.to.starts[last]) {
      const before = this.textOf(last - 1);
      if (this.to.kinds[last - 1] === TK_ID ? !BEFORE_EXPRESSION.has(before) : before === ')' || before === ']') return false;
    }
    return !(size === 2 && (c === '+' || c === '-') && this.text[this.to.starts[last]! + 1] === c);
  }

  private textOf(i: number): string {
    return i >= 0 ? this.text.slice(this.to.starts[i], this.to.ends[i]) : '';
  }

  /** Code up to the `}` that closes the bracket `until` opens, or to the end of the file. */
  private code(until: number): void {
    const { text } = this;
    const n = text.length;
    while (this.at < n) {
      const c = text.charCodeAt(this.at);
      if (isSpace(c)) {
        this.at++;
        continue;
      }
      const start = this.at;
      if (c === 47) { // /
        const d = text.charCodeAt(start + 1);
        if (d === 47) {
          const end = text.indexOf('\n', start);
          this.at = end < 0 ? n : end;
          continue;
        }
        if (d === 42) {
          const end = text.indexOf('*/', start + 2);
          if (end < 0) throw new Unreadable();
          this.at = end + 2;
          continue;
        }
        if (this.expressionNext()) {
          this.regex(start);
          continue;
        }
      }
      if (isIdStart(c)) {
        let end = start + 1;
        while (end < n && isIdPart(text.charCodeAt(end))) end++;
        this.push(TK_ID, start, end);
        continue;
      }
      if (isDigit(c) || (c === 46 && isDigit(text.charCodeAt(start + 1)))) {
        let end = start + 1;
        while (end < n) {
          const d = text.charCodeAt(end);
          if (isIdPart(d) || (d === 46 && !(text.charCodeAt(end + 1) === 46) && !isIdStart(text.charCodeAt(end + 1)))) end++;
          else if ((d === 43 || d === 45) && /[eE]/.test(text[end - 1]!) && !/^0[xX]/.test(text.slice(start, start + 2))) end++;
          else break;
        }
        this.push(TK_NUMBER, start, end);
        continue;
      }
      if (c === 34 || c === 39) {
        let end = start + 1;
        while (end < n && text.charCodeAt(end) !== c) {
          const d = text.charCodeAt(end);
          if (d === 92) end += text.startsWith('\r\n', end + 1) ? 2 : 1;
          else if (d === 10) throw new Unreadable();
          end++;
        }
        if (end >= n) throw new Unreadable();
        this.push(TK_STRING, start, end + 1);
        continue;
      }
      if (c === 96) {
        this.template(start);
        continue;
      }
      if (c === 60 && this.jsx && this.expressionNext() && this.opensElement(start)) {
        this.element(start);
        continue;
      }
      if (c === 40 || c === 91 || c === 123) {
        this.openBracket(TK_PUNCT, start, start + 1);
        continue;
      }
      if (c === 41 || c === 93 || c === 125) {
        const closesUntil = c === 125 && until >= 0 && this.open[this.open.length - 1] === until;
        this.closeBracket(TK_PUNCT, start, start + 1, closesUntil ? '' : c === 41 ? '(' : c === 93 ? '[' : '{');
        if (closesUntil) return;
        continue;
      }
      const three = text.slice(start, start + 3);
      if (PUNCTUATION3.has(three)) {
        this.push(TK_PUNCT, start, start + 3);
        continue;
      }
      const two = three.slice(0, 2);
      if (PUNCTUATION2.has(two) && !(two === '?.' && isDigit(text.charCodeAt(start + 2)))) {
        this.push(TK_PUNCT, start, start + 2);
        continue;
      }
      this.push(TK_PUNCT, start, start + 1);
    }
    if (until >= 0) throw new Unreadable();
  }

  private regex(start: number): void {
    const { text } = this;
    let end = start + 1;
    for (let inClass = false; ; end++) {
      const c = text.charCodeAt(end);
      if (end >= text.length || c === 10) throw new Unreadable();
      if (c === 92) end++;
      else if (c === 91) inClass = true;
      else if (c === 93) inClass = false;
      else if (c === 47 && !inClass) break;
    }
    end++;
    while (end < text.length && isIdPart(text.charCodeAt(end))) end++;
    this.push(TK_REGEX, start, end);
  }

  private template(start: number): void {
    const { text } = this;
    this.openBracket(TK_TEMPLATE, start, start + 1);
    while (true) {
      const c = text.charCodeAt(this.at);
      if (this.at >= text.length) throw new Unreadable();
      if (c === 92) {
        this.at += 2;
      } else if (c === 96) {
        this.closeBracket(TK_TEMPLATE, this.at, this.at + 1, '`');
        return;
      } else if (c === 36 && text.charCodeAt(this.at + 1) === 123) {
        this.openBracket(TK_PUNCT, this.at, this.at + 2);
        this.code(this.open[this.open.length - 1]!);
      } else {
        this.at++;
      }
    }
  }

  /** Whether the `<` at `start` opens an element, not a generic arrow's type parameters. */
  private opensElement(start: number): boolean {
    const head = this.text.slice(start + 1, start + 200);
    if (head.startsWith('>')) return true;
    if (!/^[A-Za-z_$]/.test(head)) return false;
    return !/^(?:const\s+)?[A-Za-z_$][\w$]*\s*(?:,|=(?!["'{\s])|extends\b(?!\s*[=/>]))/.test(head);
  }

  /** An element, from its `<` past its closing tag, its `{…}` read as code. */
  private element(start: number): void {
    const { text } = this;
    this.openBracket(TK_JSX, start, start + 1);
    if (this.tag()) {
      this.closeBracket(TK_JSX, this.at - 1, this.at, '<');
      return;
    }
    while (true) {
      if (this.at >= text.length) throw new Unreadable();
      const c = text.charCodeAt(this.at);
      if (c === 123) {
        this.openBracket(TK_PUNCT, this.at, this.at + 1);
        this.code(this.open[this.open.length - 1]!);
      } else if (c === 60) {
        if (text.charCodeAt(this.at + 1) === 47) {
          const end = text.indexOf('>', this.at);
          if (end < 0) throw new Unreadable();
          this.closeBracket(TK_JSX, end, end + 1, '<');
          return;
        }
        this.element(this.at);
      } else {
        this.at++;
      }
    }
  }

  /** An opening tag's name and attributes, up to its `>`. True when it closes itself. */
  private tag(): boolean {
    const { text } = this;
    while (this.at < text.length) {
      const c = text.charCodeAt(this.at);
      if (c === 62) {
        this.at++;
        return false;
      }
      if (c === 47 && text.charCodeAt(this.at + 1) === 62) {
        this.at += 2;
        return true;
      }
      if (c === 47 && (text.charCodeAt(this.at + 1) === 47 || text.charCodeAt(this.at + 1) === 42)) {
        const end = text.charCodeAt(this.at + 1) === 47 ? text.indexOf('\n', this.at) : text.indexOf('*/', this.at) + 1;
        if (end <= 0) throw new Unreadable();
        this.at = end + 1;
      } else if (c === 34 || c === 39) {
        const end = text.indexOf(text[this.at]!, this.at + 1);
        if (end < 0) throw new Unreadable();
        this.at = end + 1;
      } else if (c === 123) {
        this.openBracket(TK_PUNCT, this.at, this.at + 1);
        this.code(this.open[this.open.length - 1]!);
      } else if (c === 60) {
        // Type arguments, `<List<Item> items={…} />`.
        let depth = 0;
        for (; this.at < text.length; this.at++) {
          const d = text.charCodeAt(this.at);
          if (d === 60) depth++;
          else if (d === 62 && --depth === 0) break;
        }
        this.at++;
      } else {
        this.at++;
      }
    }
    throw new Unreadable();
  }
}
