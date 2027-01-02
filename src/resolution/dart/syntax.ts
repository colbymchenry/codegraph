/**
 * A small reader of Dart source for resolution: a lexer, a parser of what a
 * file declares, with its types, and one of bodies (statements, expressions
 * and patterns), enough to follow the types of values through a function
 * (./infer.ts).
 *
 * It reads programs that compile. What it can't read becomes a `bad`
 * expression or a declaration left out, never an error: the calls in it stay
 * with the strategies that go by names. Every call keeps the offset its
 * arguments start at, which is where the extractors place the reference.
 *
 * A file is read for its declarations alone, with each body skipped by its
 * brackets; a body is read when a call in it is asked about. So a file costs
 * in proportion to its size (docs/design/large-file-performance.md).
 */

// ───────────────────────────── tokens ─────────────────────────────

export const enum T { Eof, Ident, Num, Str, Punct }

interface Tokens {
  n: number;
  kind: Uint8Array;
  start: Int32Array;
  end: Int32Array;
  /** For an opening bracket, the token that closes it; else 0. */
  match: Int32Array;
}

const IDENT = /[A-Za-z_$][\w$]*/y;
const NUMBER = /0[xX][\da-fA-F_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?/y;
const SPACE = /[ \t\r\n\f\v\u00a0\ufeff]+/y;
/** The operators read as one token. One that starts with `>` is not: `>>` closes two lists of type arguments. */
const OPERATORS = ['??=', '?..', '...?', '...', '~/=', '<<=', '&&', '||', '==', '!=', '<=', '<<', '=>', '??', '?.', '..', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '~/'];
const OPERATORS_BY_FIRST = new Map<number, string[]>();
for (const op of OPERATORS) {
  const c = op.charCodeAt(0);
  const list = OPERATORS_BY_FIRST.get(c);
  if (list) list.push(op); else OPERATORS_BY_FIRST.set(c, [op]);
}
for (const list of OPERATORS_BY_FIRST.values()) list.sort((a, b) => b.length - a.length);

/** The index past the string literal that starts at `i` (at its quote or its `r`), interpolations included; `to` when it never ends. */
function stringEnd(src: string, i: number, to: number): number {
  const raw = src.charCodeAt(i) === 114;
  if (raw) i++;
  const q = src[i]!;
  const triple = src.startsWith(q + q + q, i);
  i += triple ? 3 : 1;
  while (i < to) {
    const c = src[i]!;
    if (c === q && (!triple || src.startsWith(q + q + q, i))) return i + (triple ? 3 : 1);
    if (c === '\n' && !triple) return i;
    if (!raw && c === '\\') { i += 2; continue; }
    if (!raw && c === '$' && src[i + 1] === '{') { i = interpolationEnd(src, i + 2, to); continue; }
    i++;
  }
  return to;
}

/** The index past the `}` that closes the interpolation whose code starts at `i`. */
function interpolationEnd(src: string, i: number, to: number): number {
  let depth = 1;
  while (i < to) {
    const c = src.charCodeAt(i);
    if (c === 123) depth++;
    else if (c === 125) { if (--depth === 0) return i + 1; }
    else if (c === 39 || c === 34) {
      const raw = src.charCodeAt(i - 1) === 114 && !/[\w$]/.test(src[i - 2] ?? '');
      i = stringEnd(src, raw ? i - 1 : i, to);
      continue;
    } else if (c === 47 && src.charCodeAt(i + 1) === 47) {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? to : nl;
      continue;
    }
    i++;
  }
  return to;
}

function lex(src: string, from: number, to: number): Tokens {
  let cap = Math.max(64, ((to - from) >> 2) + 16);
  let kind = new Uint8Array(cap);
  let start = new Int32Array(cap);
  let end = new Int32Array(cap);
  let n = 0;
  const push = (k: T, s: number, e: number): void => {
    if (n + 1 >= cap) {
      cap *= 2;
      const k2 = new Uint8Array(cap); k2.set(kind); kind = k2;
      const s2 = new Int32Array(cap); s2.set(start); start = s2;
      const e2 = new Int32Array(cap); e2.set(end); end = e2;
    }
    kind[n] = k; start[n] = s; end[n] = e; n++;
  };
  let i = from;
  if (i === 0 && src.startsWith('#!')) i = Math.max(0, src.indexOf('\n'));
  while (i < to) {
    const c = src.charCodeAt(i);
    if (c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0xfeff) { SPACE.lastIndex = i; SPACE.test(src); i = SPACE.lastIndex; continue; }
    if (c === 47) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) { const nl = src.indexOf('\n', i); i = nl < 0 ? to : nl; continue; }
      if (d === 42) {
        let depth = 1;
        i += 2;
        while (i < to && depth > 0) {
          const a = src.charCodeAt(i);
          if (a === 47 && src.charCodeAt(i + 1) === 42) { depth++; i += 2; } else if (a === 42 && src.charCodeAt(i + 1) === 47) { depth--; i += 2; } else i++;
        }
        continue;
      }
    }
    if (c === 39 || c === 34 || (c === 114 && (src.charCodeAt(i + 1) === 39 || src.charCodeAt(i + 1) === 34))) {
      const e = stringEnd(src, i, to);
      push(T.Str, i, e);
      i = Math.max(e, i + 1);
      continue;
    }
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36) {
      IDENT.lastIndex = i; IDENT.test(src);
      push(T.Ident, i, IDENT.lastIndex);
      i = IDENT.lastIndex;
      continue;
    }
    if ((c >= 48 && c <= 57) || (c === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      NUMBER.lastIndex = i; NUMBER.test(src);
      push(T.Num, i, NUMBER.lastIndex);
      i = NUMBER.lastIndex;
      continue;
    }
    const op = OPERATORS_BY_FIRST.get(c)?.find((o) => src.startsWith(o, i));
    push(T.Punct, i, i + (op ? op.length : 1));
    i += op ? op.length : 1;
  }
  kind[n] = T.Eof; start[n] = to; end[n] = to;
  const match = new Int32Array(n + 1);
  const open: number[] = [];
  for (let t = 0; t < n; t++) {
    if (kind[t] !== T.Punct || end[t]! - start[t]! !== 1) continue;
    const c = src.charCodeAt(start[t]!);
    if (c === 40 || c === 91 || c === 123) open.push(t);
    else if (c === 41 || c === 93 || c === 125) {
      const want = c === 41 ? 40 : c === 93 ? 91 : 123;
      let o = open.pop();
      while (o !== undefined && src.charCodeAt(start[o]!) !== want) o = open.pop();
      if (o !== undefined) match[o] = t;
    }
  }
  return { n, kind, start, end, match };
}

// ───────────────────────────── types ─────────────────────────────

export interface TypeParam { name: string; bound: TypeSyn | null }

export type TypeSyn =
  | { k: 'name'; prefix: string | null; name: string; args: TypeSyn[] }
  | { k: 'fn'; ret: TypeSyn | null; tparams: TypeParam[]; params: Param[] }
  | { k: 'record'; pos: TypeSyn[]; named: Array<[string, TypeSyn]> };

export interface Param {
  name: string;
  type: TypeSyn | null;
  named: boolean;
  /** `this.x` and `super.x` take their type from the field, and the parameter of the constructor above. */
  of: 'this' | 'super' | null;
}

// ─────────────────────────── expressions ───────────────────────────

export interface Arg { name: string | null; e: Expr }

export type Expr =
  | { k: 'id'; name: string }
  | { k: 'lit'; type: string; parts: Expr[] }
  | { k: 'this' } | { k: 'super' } | { k: 'bad' }
  /** What a cascade's sections (`..a()`) are written on. */
  | { k: 'target' }
  | { k: 'get'; on: Expr; name: string }
  /** `.red`, `.parse(x)`: a static member or constructor of the type that is expected there. */
  | { k: 'short'; name: string }
  | { k: 'call'; on: Expr; targs: TypeSyn[] | null; args: Arg[]; at: number; from: number }
  | { k: 'inst'; on: Expr; targs: TypeSyn[] }
  | { k: 'new'; type: TypeSyn & { k: 'name' }; args: Arg[]; at: number; from: number }
  | { k: 'index'; on: Expr; e: Expr }
  | { k: 'unary'; op: string; e: Expr }
  | { k: 'binary'; op: string; l: Expr; r: Expr }
  | { k: 'is'; e: Expr; type: TypeSyn; not: boolean }
  | { k: 'as'; e: Expr; type: TypeSyn }
  | { k: 'cond'; c: Expr; a: Expr; b: Expr }
  | { k: 'assign'; op: string; l: Expr; r: Expr }
  | { k: 'await'; e: Expr } | { k: 'throw'; e: Expr }
  | { k: 'cascade'; on: Expr; sections: Expr[] }
  | { k: 'list'; targs: TypeSyn[] | null; items: Item[] }
  | { k: 'braces'; targs: TypeSyn[] | null; items: Item[] }
  | { k: 'record'; args: Arg[] }
  | { k: 'fn'; fn: Closure }
  | { k: 'switch'; e: Expr; cases: Case[] };

export type Item =
  | { k: 'item'; e: Expr }
  | { k: 'entry'; key: Expr; value: Expr }
  | { k: 'spread'; e: Expr }
  | { k: 'if'; c: Cond; then: Item; else: Item | null }
  | { k: 'for'; head: ForHead; body: Item };

export interface Closure { tparams: TypeParam[]; params: Param[]; body: Body; ret: TypeSyn | null; name: string | null }
export type Flavor = '' | 'async' | 'sync*' | 'async*';
export type Body = { flavor: Flavor; stmts: Stmt[] | null; e: Expr | null };
/** `if (x case P when g)`, or a plain condition. */
export interface Cond { e: Expr; pattern: Pattern | null; guard: Expr | null }
export interface Case { patterns: Pattern[]; guard: Expr | null; e: Expr | null; stmts: Stmt[] }

export type Pattern =
  | { k: 'bind'; name: string; type: TypeSyn | null }
  | { k: 'object'; type: TypeSyn & { k: 'name' }; fields: PatternField[] }
  | { k: 'record'; fields: PatternField[] }
  | { k: 'list'; type: TypeSyn | null; items: Array<{ rest: boolean; p: Pattern | null }> }
  | { k: 'map'; targs: TypeSyn[] | null; entries: Array<[Expr, Pattern]> }
  | { k: 'and' | 'or'; l: Pattern; r: Pattern }
  | { k: 'cast'; p: Pattern; type: TypeSyn }
  | { k: 'value'; e: Expr };
export interface PatternField { name: string | null; p: Pattern }

export type ForHead =
  | { k: 'in'; name: string | null; type: TypeSyn | null; pattern: Pattern | null; e: Expr; await: boolean }
  | { k: 'loop'; init: Stmt | null; c: Expr | null; step: Expr[] };

export type Stmt =
  | { k: 'var'; type: TypeSyn | null; vars: Array<{ name: string; init: Expr | null }> }
  /** `var (a, b) = e`; `set` where it assigns to variables that are there. */
  | { k: 'pattern'; pattern: Pattern; e: Expr; set: boolean }
  | { k: 'expr'; e: Expr }
  | { k: 'block'; stmts: Stmt[] }
  | { k: 'if'; c: Cond; then: Stmt; else: Stmt | null }
  | { k: 'for'; head: ForHead; body: Stmt }
  | { k: 'while'; c: Expr; body: Stmt; first: boolean }
  | { k: 'switch'; e: Expr; cases: Case[] }
  | { k: 'try'; body: Stmt; catches: Array<{ type: TypeSyn | null; name: string | null; trace: string | null; body: Stmt }>; fin: Stmt | null }
  | { k: 'return'; e: Expr | null }
  | { k: 'yield'; e: Expr; star: boolean }
  | { k: 'fn'; fn: Closure }
  /** `break` and `continue`: what follows is not reached. */
  | { k: 'leave' };

// ─────────────────────────── declarations ───────────────────────────

export interface FnDecl {
  k: 'fn';
  name: string;
  /** Where its name is, and where its text starts past the annotations. */
  at: number;
  from: number;
  what: 'function' | 'getter' | 'setter' | 'operator' | 'constructor' | 'factory';
  static: boolean;
  tparams: TypeParam[];
  params: Param[];
  ret: TypeSyn | null;
  /** A constructor's initializers and body, a function's body, with its defaults; null when it has none. */
  body: [number, number] | null;
  /** `factory A() = B;` */
  redirect: TypeSyn | null;
}

export interface VarDecl {
  k: 'var';
  name: string;
  at: number;
  static: boolean;
  /** A constant to the graph: `const` or `final` at the top level or `static`, with its value. */
  kept: boolean;
  type: TypeSyn | null;
  init: [number, number] | null;
}

export type Member = FnDecl | VarDecl;

export interface TypeDecl {
  k: 'class' | 'mixin' | 'enum' | 'extension' | 'extension type';
  name: string;
  at: number;
  from: number;
  tparams: TypeParam[];
  super: TypeSyn | null;
  mixins: TypeSyn[];
  interfaces: TypeSyn[];
  /** What a mixin may be mixed into, or an extension adds to. */
  on: TypeSyn[];
  members: Member[];
  /** Where its body is: an enum's constants are in it with their arguments. */
  body: [number, number] | null;
  constants: Array<{ name: string; args: [number, number] | null }>;
  /** The constructor in its header (`class A(int x)`), whose parameters its fields' initializers can name. */
  primary: FnDecl | null;
}

export interface AliasDecl { k: 'alias'; name: string; at: number; tparams: TypeParam[]; type: TypeSyn | null }

export type Decl = FnDecl | VarDecl | TypeDecl | AliasDecl;

export interface FileSyntax { decls: Decl[]; lineStarts: Int32Array }

// ───────────────────────────── parser ─────────────────────────────

/** Words that start no type and name no value. */
const RESERVED: ReadonlySet<string> = new Set([
  'assert', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'do', 'else', 'enum', 'extends', 'false', 'final', 'finally', 'for', 'if', 'in', 'is',
  'new', 'null', 'rethrow', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'var', 'while', 'with',
]);
const MODIFIERS: ReadonlySet<string> = new Set(['external', 'static', 'abstract', 'covariant', 'late', 'augment']);
const CLASS_MODIFIERS: ReadonlySet<string> = new Set(['abstract', 'base', 'interface', 'final', 'sealed', 'mixin', 'macro', 'augment']);
const BINARY: Readonly<Record<string, number>> = {
  '??': 1, '||': 2, '&&': 3, '==': 4, '!=': 4, '<': 5, '>': 5, '<=': 5, '>=': 5, '|': 6, '^': 7, '&': 8, '<<': 9, '>>': 9, '>>>': 9, '+': 10, '-': 10, '*': 11, '/': 11, '%': 11, '~/': 11,
};
const ASSIGN: ReadonlySet<string> = new Set(['=', '??=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '~/=', '<<=', '>>=', '>>>=']);
/** What may follow `a<b>` when that is a list of type arguments and not two comparisons. */
const AFTER_TYPE_ARGS: ReadonlySet<string> = new Set(['(', ')', ']', '}', ':', ';', ',', '.', '?.', '==', '!=', '..', '?..', '?', '??', '&&', '||', '{', '[', '=']);

class Unreadable extends Error {}
/** Also code that is nested past the stack. */
function unreadable(e: unknown): boolean { return e instanceof Unreadable || e instanceof RangeError; }

class DartParser {
  private readonly t: Tokens;
  private p = 0;

  constructor(private readonly src: string, from = 0, to = src.length) {
    this.t = lex(src, from, to);
  }

  // tokens
  private text(i = this.p): string { return this.src.slice(this.t.start[i]!, this.t.end[i]!); }
  private at(i = this.p): number { return this.t.start[i]!; }
  private is(s: string, i = this.p): boolean {
    return i < this.t.n && this.t.kind[i] !== T.Str && this.t.end[i]! - this.t.start[i]! === s.length && this.src.startsWith(s, this.t.start[i]!);
  }
  private eat(s: string): boolean { if (!this.is(s)) return false; this.p++; return true; }
  private need(s: string): void { if (!this.eat(s)) throw new Unreadable(`${s} at ${this.at()}`); }
  private ident(i = this.p): boolean { return i < this.t.n && this.t.kind[i] === T.Ident; }
  /** An identifier that can name a thing. */
  private nameable(i = this.p): boolean { return this.ident(i) && !RESERVED.has(this.text(i)); }
  private name(): string { if (!this.ident()) throw new Unreadable(`name at ${this.at()}`); return this.text(this.p++); }
  private done(): boolean { return this.p >= this.t.n; }
  private adjacent(i: number): boolean { return this.t.end[i] === this.t.start[i + 1]; }
  /** Past the bracket group at the current token. */
  private skipGroup(): void {
    const m = this.t.match[this.p]!;
    if (!m) throw new Unreadable(`unclosed at ${this.at()}`);
    this.p = m + 1;
  }
  private attempt<R>(f: () => R | null): R | null {
    const p = this.p;
    try {
      const r = f();
      if (r !== null) return r;
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
    }
    this.p = p;
    return null;
  }

  // ── types ──

  private typeParams(): TypeParam[] {
    const out: TypeParam[] = [];
    if (!this.eat('<')) return out;
    while (!this.is('>')) {
      this.annotations();
      if ((this.is('in') || this.is('out') || this.is('inout')) && this.ident(this.p + 1)) this.p++;
      const name = this.name();
      out.push({ name, bound: this.eat('extends') ? this.type() : null });
      if (!this.eat(',')) break;
    }
    this.need('>');
    return out;
  }

  private typeArgs(): TypeSyn[] {
    const out: TypeSyn[] = [];
    this.need('<');
    while (!this.is('>')) {
      this.annotations();
      out.push(this.type());
      if (!this.eat(',')) break;
    }
    this.need('>');
    return out;
  }

  type(): TypeSyn {
    let t: TypeSyn;
    if (this.is('(')) t = this.recordType();
    else if (this.is('Function') && (this.is('(', this.p + 1) || this.is('<', this.p + 1))) t = this.fnType(null);
    else t = this.namedType();
    this.eatQuestion();
    while (this.is('Function') && (this.is('(', this.p + 1) || this.is('<', this.p + 1))) {
      t = this.fnType(t);
      this.eatQuestion();
    }
    return t;
  }

  private eatQuestion(): void { this.eat('?'); }

  private namedType(): TypeSyn & { k: 'name' } {
    if (!this.ident() || (RESERVED.has(this.text()))) throw new Unreadable(`type at ${this.at()}`);
    let name = this.name();
    let prefix: string | null = null;
    if (this.is('.') && this.ident(this.p + 1) && !this.is('new', this.p + 1)) {
      prefix = name;
      this.p++;
      name = this.name();
    }
    return { k: 'name', prefix, name, args: this.is('<') ? this.typeArgs() : [] };
  }

  private fnType(ret: TypeSyn | null): TypeSyn {
    this.need('Function');
    const tparams = this.typeParams();
    return { k: 'fn', ret, tparams, params: this.params(true) };
  }

  private recordType(): TypeSyn {
    const pos: TypeSyn[] = [];
    const named: Array<[string, TypeSyn]> = [];
    this.need('(');
    while (!this.is(')')) {
      if (this.eat('{')) {
        while (!this.is('}')) {
          this.annotations();
          const t = this.type();
          named.push([this.name(), t]);
          if (!this.eat(',')) break;
        }
        this.need('}');
        break;
      }
      this.annotations();
      pos.push(this.type());
      if (this.nameable()) this.p++;
      if (!this.eat(',')) break;
    }
    this.need(')');
    return { k: 'record', pos, named };
  }

  /** A parameter list. In a function type a parameter may be a type alone. */
  private params(inType = false): Param[] {
    const out: Param[] = [];
    this.need('(');
    let named = false;
    while (!this.is(')')) {
      if (this.eat('{')) { named = true; continue; }
      if (this.eat('[') || this.eat(']') || this.eat('}') || this.eat(',')) continue;
      out.push(this.param(named, inType));
      if (this.eat('=') || this.eat(':')) this.expr();
      if (!this.is(',') && !this.is(')') && !this.is(']') && !this.is('}')) throw new Unreadable(`parameter at ${this.at()}`);
    }
    this.need(')');
    return out;
  }

  private param(named: boolean, inType: boolean): Param {
    this.annotations();
    while ((this.is('required') || this.is('covariant') || this.is('final') || this.is('const') || this.is('var') || this.is('late')) && !this.endsParam(this.p + 1)) this.p++;
    // `x`, `this.x`, `super.x`, with no type.
    const bare = (): Param | null => {
      let of: Param['of'] = null;
      if ((this.is('this') || this.is('super')) && this.is('.', this.p + 1)) { of = this.is('this') ? 'this' : 'super'; this.p += 2; }
      if (!this.ident()) return null;
      const name = this.name();
      if (this.is('(') || this.is('<')) {
        const tparams = this.typeParams();
        const params = this.params();
        this.eat('?');
        return this.endsParam(this.p) ? { name, type: { k: 'fn', ret: null, tparams, params }, named, of } : null;
      }
      return this.endsParam(this.p) ? { name, type: null, named, of } : null;
    };
    if (!inType || named) {
      const b = this.attempt(bare);
      if (b) return b;
    }
    const type = this.type();
    if (this.endsParam(this.p)) return { name: '', type, named, of: null };
    const b = bare();
    if (!b) throw new Unreadable(`parameter at ${this.at()}`);
    return { ...b, type: b.type?.k === 'fn' ? { ...b.type, ret: type } : type };
  }

  private endsParam(i: number): boolean { return this.is(',', i) || this.is(')', i) || this.is(']', i) || this.is('}', i) || this.is('=', i) || this.is(':', i); }

  private annotations(): void {
    while (this.is('@')) {
      this.p++;
      this.name();
      while (this.is('.') && this.ident(this.p + 1)) this.p += 2;
      // `@A (int, int) f()` is a record type; an argument list is against its name.
      if (this.is('<')) this.attempt(() => { this.typeArgs(); return this.is('(') || null; });
      if (this.is('(') && this.adjacent(this.p - 1)) this.skipGroup();
    }
  }

  // ── declarations ──

  file(): FileSyntax {
    const decls: Decl[] = [];
    while (!this.done()) {
      const p = this.p;
      try {
        this.declaration(decls);
      } catch (e) {
        if (!unreadable(e)) throw e;
        this.p = Math.max(this.p, p);
        this.recover(p);
      }
      if (this.p === p) this.p++;
    }
    const lines = [0];
    for (let i = this.src.indexOf('\n'); i >= 0; i = this.src.indexOf('\n', i + 1)) lines.push(i + 1);
    return { decls, lineStarts: Int32Array.from(lines) };
  }

  /** Past the declaration that could not be read, from its first token `p`: its `;` or its body. */
  private recover(p: number): void {
    this.p = p;
    while (!this.done()) {
      if (this.eat(';')) return;
      if (this.is('}')) return;
      if (this.is('{')) { const m = this.t.match[this.p]!; this.p = m ? m + 1 : this.t.n; return; }
      const m = this.t.match[this.p]!;
      this.p = m ? m + 1 : this.p + 1;
    }
  }

  private declaration(out: Decl[]): void {
    this.annotations();
    const from = this.at();
    if (this.eat(';')) return;
    if ((this.is('import') || this.is('export') || this.is('library') || this.is('part')) && !this.is('(', this.p + 1) && !this.is('=', this.p + 1)) {
      this.toSemicolon();
      return;
    }
    if (this.is('typedef') && this.ident(this.p + 1)) { this.p++; out.push(this.alias()); return; }
    let q = this.p;
    while (this.ident(q) && CLASS_MODIFIERS.has(this.text(q)) && !(this.is('mixin', q) && this.nameable(q + 1) && !this.is('class', q + 1)) && !this.is('class', q)) q++;
    if (this.is('class', q) && this.ident(q + 1)) { this.p = q + 1; out.push(this.typeDecl('class', from)); return; }
    if (this.is('mixin', q) && this.nameable(q + 1)) { this.p = q + 1; out.push(this.typeDecl('mixin', from)); return; }
    if (this.is('enum') && this.nameable(this.p + 1)) { this.p++; out.push(this.typeDecl('enum', from)); return; }
    if (this.is('extension') && (this.ident(this.p + 1) || this.is('<', this.p + 1)) && !this.is('(', this.p + 2)) {
      this.p++;
      if (this.is('type') && this.ident(this.p + 1) && !this.is('on', this.p + 1)) {
        this.p++;
        this.eat('const');
        out.push(this.typeDecl('extension type', from));
      } else out.push(this.typeDecl('extension', from));
      return;
    }
    this.member(out as Member[], null, from);
  }

  private alias(): AliasDecl {
    // `typedef F<T> = …;`, or the older `typedef R F<T>(params);`
    const fresh = this.attempt(() => {
      const at = this.at();
      const name = this.name();
      const tparams = this.typeParams();
      if (!this.eat('=')) return null;
      const type = this.type();
      this.need(';');
      return { k: 'alias' as const, name, at, tparams, type };
    });
    if (fresh) return fresh;
    const ret = this.attempt(() => { const t = this.type(); return this.ident() ? t : null; });
    const at = this.at();
    const name = this.name();
    const tparams = this.typeParams();
    const params = this.params();
    this.need(';');
    return { k: 'alias', name, at, tparams, type: { k: 'fn', ret, tparams: [], params } };
  }

  private typeDecl(k: TypeDecl['k'], from: number): TypeDecl {
    const at = this.at();
    const d: TypeDecl = { k, name: '', at, from, tparams: [], super: null, mixins: [], interfaces: [], on: [], members: [], body: null, constants: [], primary: null };
    if (k === 'class') this.eat('const');
    if (!(k === 'extension' && this.is('on') && !this.is('on', this.p + 1)) && this.ident()) d.name = this.name();
    d.tparams = this.typeParams();
    // A primary constructor: `class Point(final int x)`, and what an extension type wraps.
    if (this.is('.') && this.ident(this.p + 1)) { this.p++; this.primary(d, this.name(), from); } else if (this.is('(')) this.primary(d, '', from);
    if (k === 'class' && this.eat('=')) {
      // `class A = B with M;`
      d.super = this.type();
      if (this.eat('with')) d.mixins = this.typeList();
      if (this.eat('implements')) d.interfaces = this.typeList();
      this.eat(';');
      return d;
    }
    for (;;) {
      if (this.eat('extends')) {
        d.super = this.type();
        if (this.is('(')) this.skipGroup();
      } else if (this.eat('with')) d.mixins = this.typeList();
      else if (this.eat('implements')) d.interfaces = this.typeList();
      else if (this.eat('on')) d.on = this.typeList();
      else break;
    }
    if (this.eat(';')) return d;
    if (!this.is('{')) throw new Unreadable(`body at ${this.at()}`);
    const close = this.t.match[this.p]!;
    if (!close) throw new Unreadable(`unclosed at ${this.at()}`);
    d.body = [this.at(), this.t.end[close]!];
    this.p++;
    if (k === 'enum') this.enumConstants(d, close);
    while (this.p < close) {
      const p = this.p;
      try {
        this.annotations();
        // `this : super(…) {…}`: the body of the constructor in the header.
        if (d.primary && this.is('this') && (this.is(':', this.p + 1) || this.is('{', this.p + 1))) { this.p++; d.primary.body = this.bodyRange(this.at()); continue; }
        if (this.p < close && !this.eat(';')) this.member(d.members, d.name, this.at());
      } catch (e) {
        if (!(e instanceof Unreadable)) throw e;
        this.recover(p);
      }
      if (this.p === p) this.p++;
    }
    this.p = close + 1;
    return d;
  }

  private primary(d: TypeDecl, name: string, from: number): void {
    const open = this.p;
    const params = this.params();
    d.primary = { k: 'fn', name: name === 'new' ? '' : name, at: d.at, from, what: 'constructor', static: true, tparams: [], params, ret: null, body: null, redirect: null };
    d.members.push(d.primary);
    if (d.k === 'extension type') {
      const p = params[0];
      if (p) d.members.push({ k: 'var', name: p.name, at: this.at(open), static: false, kept: false, type: p.type, init: null });
      return;
    }
    // A parameter written `final` or `var` declares a field.
    for (let i = open + 1, depth = 0; i < this.p - 1; i++) {
      if (this.is('(', i) || this.is('<', i)) depth++;
      else if (this.is(')', i) || this.is('>', i)) depth--;
      else if (depth === 0 && (this.is('final', i) || this.is('var', i))) {
        let e = i + 1;
        while (e < this.p && !this.endsParam(e)) e = this.t.match[e] ? this.t.match[e]! + 1 : e + 1;
        const p = params.find((x) => x.name === this.text(e - 1));
        if (p) d.members.push({ k: 'var', name: p.name, at: this.at(e - 1), static: false, kept: false, type: p.type, init: null });
      }
    }
  }

  private typeList(): TypeSyn[] {
    const out = [this.type()];
    while (this.eat(',')) out.push(this.type());
    return out;
  }

  private enumConstants(d: TypeDecl, close: number): void {
    while (this.p < close && !this.is(';')) {
      this.annotations();
      if (!this.ident()) break;
      const name = this.name();
      if (this.is('<')) this.attempt(() => this.typeArgs());
      if (this.is('.') && this.ident(this.p + 1)) this.p += 2;
      let args: [number, number] | null = null;
      if (this.is('(')) { const from = this.at(); this.skipGroup(); args = [from, this.t.end[this.p - 1]!]; }
      d.constants.push({ name, args });
      if (!this.eat(',')) break;
    }
    this.eat(';');
  }

  private toSemicolon(): void {
    while (!this.done() && !this.is(';')) {
      const m = this.t.match[this.p]!;
      this.p = m ? m + 1 : this.p + 1;
    }
    this.eat(';');
  }

  /** A function, constructor or variables, of `cls` or at the top level. */
  private member(out: Member[], cls: string | null, from: number): void {
    let isStatic = cls === null;
    let factory = false;
    for (;;) {
      const open = this.is('(', this.p + 1) ? this.t.match[this.p + 1]! : 0;
      // `static (int, int) f()` starts a record's type.
      if (this.ident() && MODIFIERS.has(this.text()) && (!this.is('(', this.p + 1) || (open > 0 && (this.ident(open + 1) || this.is('?', open + 1)) && !this.is('async', open + 1) && !this.is('sync', open + 1))) && !this.is('=', this.p + 1) && !this.is(';', this.p + 1)) {
        if (this.is('static')) isStatic = true;
        this.p++;
      } else if (this.is('factory') && this.ident(this.p + 1)) { factory = true; this.p++; } else break;
    }
    if (this.is('const') && cls !== null && this.ident(this.p + 1) && (this.text(this.p + 1) === cls || factory) && (this.is('(', this.p + 2) || this.is('.', this.p + 2))) this.p++;
    if (this.is('const') && factory) this.p++;
    // `A(…)`, `A.named(…)`, and since Dart 3.13 `new(…)`, `new named(…)`.
    if (cls !== null && (this.text() === cls || (factory && this.ident()) || (this.is('new') && (this.is('(', this.p + 1) || this.ident(this.p + 1))))) {
      const at = this.at();
      const viaNew = this.is('new');
      let q = this.p + 1;
      let name = '';
      let nameAt = at;
      // `factory fromJson(…)`, of Dart 3.13, leaves the class out.
      if (factory && !viaNew && this.text() !== cls && this.is('(', q)) name = this.text();
      else if (viaNew && this.ident(q)) { name = this.text(q); nameAt = this.at(q); q++; } else if (this.is('.', q) && this.ident(q + 1)) { name = this.text(q + 1); nameAt = this.at(q + 1); q += 2; }
      if (this.is('(', q)) {
        this.p = q;
        const open = this.at();
        const params = this.params();
        const fn: FnDecl = { k: 'fn', name: name === 'new' ? '' : name, at: nameAt, from, what: factory ? 'factory' : 'constructor', static: true, tparams: [], params, ret: null, body: null, redirect: null };
        out.push(fn);
        if (this.eat('=')) { fn.redirect = this.type(); this.toSemicolon(); return; }
        fn.body = this.bodyRange(open);
        return;
      }
    }
    if (this.is('var') || this.is('final') || this.is('const')) {
      const kept = isStatic && !this.is('var');
      this.p++;
      const type = this.attempt(() => { const t = this.type(); return this.nameable() ? t : null; });
      this.variables(out, type, isStatic, kept);
      return;
    }
    const accessor = (this.is('get') || this.is('set')) && this.ident(this.p + 1);
    const typed = accessor ? null : this.attempt(() => {
      const t = this.type();
      // `get x`, `operator +` and a name follow a type; else what was read is the name.
      return this.ident() && !this.is('async') ? t : null;
    });
    let what: FnDecl['what'] = 'function';
    if (this.is('get') && this.ident(this.p + 1)) { what = 'getter'; this.p++; } else if (this.is('set') && this.ident(this.p + 1)) { what = 'setter'; this.p++; }
    const at = this.at();
    let name: string;
    if (this.is('operator') && !this.is('(', this.p + 1)) {
      this.p++;
      const s = this.at();
      while (!this.done() && !(this.is('(') && this.at() > s)) this.p++;
      // `operator ()` is no operator, and `operator [](i)` has its brackets read as one.
      name = this.src.slice(s, this.at()).trim();
      what = 'operator';
    } else name = this.name();
    if (what === 'function' && !this.is('(') && !this.is('<')) { this.p--; this.variables(out, typed, isStatic); return; }
    const tparams = this.typeParams();
    const open = this.at();
    const params = this.is('(') ? this.params() : [];
    const fn: FnDecl = { k: 'fn', name, at, from, what, static: isStatic, tparams, params, ret: typed, body: null, redirect: null };
    out.push(fn);
    fn.body = this.bodyRange(open);
  }

  /** The range from `open`, where the parameters start, to the end of the body, and past it. */
  private bodyRange(open: number): [number, number] | null {
    while (!this.done() && !this.is(';') && !this.is('}')) {
      if (this.is('{')) {
        // In an initializer (`: a = {}, b = const {}`) a brace is a value.
        const before = this.p - 1;
        const value = this.is('=', before) || this.is(',', before) || this.is('(', before) || this.is(':', before) || this.is('?', before) || this.is('??', before) || this.is('>', before) || this.is('const', before);
        this.skipGroup();
        if (!value) return [open, this.t.end[this.p - 1]!];
        continue;
      }
      if (this.is('=>')) { this.toSemicolon(); return [open, this.t.end[this.p - 1]!]; }
      const m = this.t.match[this.p]!;
      this.p = m ? m + 1 : this.p + 1;
    }
    const end = this.at();
    const has = this.t.start[this.p]! > open && this.eat(';');
    return has ? [open, end] : null;
  }

  private variables(out: Member[], type: TypeSyn | null, isStatic: boolean, kept = false): void {
    for (;;) {
      const at = this.at();
      const name = this.name();
      let init: [number, number] | null = null;
      if (this.eat('=')) {
        const s = this.at();
        // One initializer runs to the `;`. With a comma on the way it has to be read to tell.
        let q = this.p;
        let comma = false;
        while (q < this.t.n && !this.is(';', q)) { if (this.is(',', q)) comma = true; q = this.t.match[q] ? this.t.match[q]! + 1 : q + 1; }
        if (!comma || this.attempt(() => { this.expr(); return true; }) === null) this.p = q;
        init = [s, this.t.end[this.p - 1]!];
      }
      out.push({ k: 'var', name, at, static: isStatic, kept: kept && init !== null, type, init });
      if (!this.eat(',')) break;
    }
    this.toSemicolon();
  }

  // ── bodies ──

  /** What a body range holds: the parameters' defaults, a constructor's initializers, and the body. */
  fnBody(): { defaults: Expr[]; inits: Expr[]; body: Body } {
    const defaults: Expr[] = [];
    const inits: Expr[] = [];
    if (this.is('(')) {
      const close = this.t.match[this.p]!;
      this.p++;
      while (this.p < close) {
        const open = this.is('(') || this.is('<') ? this.attempt(() => { if (this.is('<')) this.typeArgs(); else this.skipGroup(); return true; }) : null;
        if (open) continue;
        if ((this.is('=') || this.is(':')) ) { this.p++; defaults.push(this.expr()); continue; }
        this.p++;
      }
      this.p = close + 1;
    }
    if (this.eat(':')) {
      do {
        if (this.is('assert') && this.is('(', this.p + 1)) { this.p++; inits.push({ k: 'record', args: this.args() }); continue; }
        inits.push(this.expr());
      } while (this.eat(','));
    }
    return { defaults, inits, body: this.done() ? { flavor: '', stmts: [], e: null } : this.body() };
  }

  value(): Expr { return this.expr(); }
  argsOnly(): Arg[] { return this.args(); }

  private body(): Body {
    let flavor: Flavor = '';
    if (this.is('async') || this.is('sync')) {
      const a = this.name();
      flavor = this.eat('*') ? (a === 'async' ? 'async*' : 'sync*') : 'async';
    }
    if (this.eat('=>')) { const e = this.expr(); return { flavor, stmts: null, e }; }
    return { flavor, stmts: this.block(), e: null };
  }

  private block(): Stmt[] {
    const close = this.t.match[this.p]!;
    this.need('{');
    return this.stmtsTo(close || this.t.n, close ? close + 1 : this.t.n);
  }

  private stmtsTo(end: number, after: number): Stmt[] {
    const out: Stmt[] = [];
    while (this.p < end) {
      const p = this.p;
      try {
        out.push(this.stmt());
      } catch (e) {
        if (!(e instanceof Unreadable)) throw e;
        this.recover(p);
        out.push({ k: 'expr', e: { k: 'bad' } });
      }
      if (this.p === p) this.p++;
    }
    this.p = after;
    return out;
  }

  private stmt(): Stmt {
    this.annotations();
    if (this.is('{')) return { k: 'block', stmts: this.block() };
    if (this.eat(';')) return { k: 'block', stmts: [] };
    if (this.ident()) {
      const w = this.text();
      const call = this.is('(', this.p + 1);
      switch (w) {
        case 'if': {
          this.p++;
          const c = this.cond();
          const then = this.stmt();
          return { k: 'if', c, then, else: this.eat('else') ? this.stmt() : null };
        }
        case 'for': {
          this.p++;
          const head = this.forHead(false);
          return { k: 'for', head, body: this.stmt() };
        }
        case 'await':
          if (this.is('for', this.p + 1)) { this.p += 2; const head = this.forHead(true); return { k: 'for', head, body: this.stmt() }; }
          break;
        case 'while': {
          this.p++;
          this.need('(');
          const c = this.expr();
          this.need(')');
          return { k: 'while', c, body: this.stmt(), first: false };
        }
        case 'do': {
          this.p++;
          const body = this.stmt();
          this.need('while');
          this.need('(');
          const c = this.expr();
          this.need(')');
          this.eat(';');
          return { k: 'while', c, body, first: true };
        }
        case 'switch': {
          const s = this.attempt(() => this.switchStmt());
          if (s) return s;
          break;
        }
        case 'try': return this.tryStmt();
        case 'return': { this.p++; const e = this.is(';') ? null : this.expr(); this.need(';'); return { k: 'return', e }; }
        case 'rethrow': this.p++; this.eat(';'); return { k: 'leave' };
        case 'break': case 'continue': this.p++; if (this.ident()) this.p++; this.eat(';'); return { k: 'leave' };
        case 'yield':
          if (!call || this.is('(', this.p + 1)) {
            const y = this.attempt(() => { this.p++; const star = this.eat('*'); const e = this.expr(); this.need(';'); return { k: 'yield' as const, e, star }; });
            if (y) return y;
          }
          break;
        case 'assert': { this.p++; const args = this.args(); this.eat(';'); return { k: 'expr', e: { k: 'record', args } }; }
        case 'var': case 'final': case 'late': case 'const': {
          const v = this.attempt(() => { const x = this.varStmt(); this.need(';'); return x; });
          if (v) return v;
          break;
        }
        default:
          if (this.is(':', this.p + 1)) { this.p += 2; return this.stmt(); }
      }
      if (!RESERVED.has(w) && w !== 'await' && w !== 'yield') {
        const d = this.attempt(() => this.typedStmt());
        if (d) return d;
      }
    } else if (this.is('(') || this.is('[')) {
      const d = this.attempt(() => this.typedStmt());
      if (d) return d;
      // `(a, b) = f();`
      const set = this.attempt(() => {
        const pattern = this.patternPrimary(true);
        if (pattern.k === 'bind' || !this.eat('=')) return null;
        const e = this.expr();
        this.need(';');
        return { k: 'pattern' as const, pattern, e, set: true };
      });
      if (set) return set;
    }
    const e = this.expr();
    if (!this.eat(';') && !this.done() && !this.is('}')) throw new Unreadable(`; at ${this.at()}`);
    return { k: 'expr', e };
  }

  /** `var x = …`, `final T x = …`, `var (a, b) = …`, up to its `;`. */
  private varStmt(): Stmt | null {
    this.eat('late');
    const word = this.is('var') || this.is('final') || this.is('const');
    if (word) {
      this.p++;
      if (this.is('(') || this.is('[') || this.is('{') || (this.nameable() && !this.is('=', this.p + 1))) {
        const d = this.attempt(() => {
          const pattern = this.patternPrimary(true);
          if (pattern.k === 'bind' || pattern.k === 'value' || !this.eat('=')) return null;
          return { k: 'pattern' as const, pattern, e: this.expr(), set: false };
        });
        if (d) return d;
      }
    }
    const type = this.attempt(() => { const t = this.type(); return this.nameable() ? t : null; });
    if (!word && !type) return null;
    return { k: 'var', type, vars: this.varList() };
  }

  private varList(): Array<{ name: string; init: Expr | null }> {
    const vars: Array<{ name: string; init: Expr | null }> = [];
    do {
      const name = this.name();
      vars.push({ name, init: this.eat('=') ? this.expr() : null });
    } while (this.eat(','));
    return vars;
  }

  /** `T x = …;`, `T f(…) {…}`, `f(…) {…}`: a declaration that starts with no keyword. */
  private typedStmt(): Stmt | null {
    const type = this.attempt(() => { const t = this.type(); return this.nameable() && !this.is('is') && !this.is('as') ? t : null; });
    if (type && (this.is('=', this.p + 1) || this.is(';', this.p + 1) || this.is(',', this.p + 1))) {
      const vars = this.varList();
      this.need(';');
      return { k: 'var', type, vars };
    }
    if (!this.nameable() || !(this.is('(', this.p + 1) || this.is('<', this.p + 1))) return null;
    const name = this.name();
    const tparams = this.typeParams();
    const params = this.params();
    if (!this.is('{') && !this.is('=>') && !((this.is('async') || this.is('sync')) && (this.is('{', this.p + 1) || this.is('=>', this.p + 1) || this.is('*', this.p + 1)))) return null;
    const body = this.body();
    this.eat(';');
    return { k: 'fn', fn: { tparams, params, body, ret: type, name } };
  }

  private cond(): Cond {
    this.need('(');
    const e = this.expr();
    const pattern = this.eat('case') ? this.pattern() : null;
    const guard = pattern && this.eat('when') ? this.expr() : null;
    this.need(')');
    return { e, pattern, guard };
  }

  private forHead(isAwait: boolean): ForHead {
    this.need('(');
    const each = this.attempt<ForHead>(() => {
      this.annotations();
      const word = this.is('var') || this.is('final');
      if (word) this.p++;
      if (word) {
        const q = this.attempt(() => { const p = this.patternPrimary(true); return p.k !== 'bind' && p.k !== 'value' && this.eat('in') ? p : null; });
        if (q) return { k: 'in', name: null, type: null, pattern: q, e: this.expr(), await: isAwait };
      }
      const type = this.attempt(() => { const t = this.type(); return this.nameable() && this.is('in', this.p + 1) ? t : null; });
      const name = this.name();
      if (!this.eat('in')) return null;
      return { k: 'in', name, type: type ?? null, pattern: null, e: this.expr(), await: isAwait };
    });
    if (each) { this.need(')'); return each; }
    let init: Stmt | null = null;
    if (!this.is(';')) {
      init = this.attempt(() => this.varStmt());
      if (!init) { const list: Stmt[] = []; do list.push({ k: 'expr', e: this.expr() }); while (this.eat(',')); init = { k: 'block', stmts: list }; }
    }
    this.need(';');
    const c = this.is(';') ? null : this.expr();
    this.need(';');
    const step: Expr[] = [];
    while (!this.is(')')) { step.push(this.expr()); if (!this.eat(',')) break; }
    this.need(')');
    return { k: 'loop', init, c, step };
  }

  private switchStmt(): Stmt {
    this.need('switch');
    this.need('(');
    const e = this.expr();
    this.need(')');
    const close = this.t.match[this.p]!;
    this.need('{');
    const cases: Case[] = [];
    while (this.p < close) {
      const c: Case = { patterns: [], guard: null, e: null, stmts: [] };
      for (;;) {
        if (this.ident() && this.is(':', this.p + 1) && !this.is('default')) { this.p += 2; continue; }
        if (this.eat('case')) { c.patterns.push(this.pattern()); if (this.eat('when')) c.guard = this.expr(); this.need(':'); continue; }
        if (this.is('default') && this.is(':', this.p + 1)) { this.p += 2; continue; }
        break;
      }
      while (this.p < close && !this.is('case') && !(this.is('default') && this.is(':', this.p + 1)) && !(this.ident() && this.is(':', this.p + 1) && (this.is('case', this.p + 2) || this.is('default', this.p + 2)))) {
        const p = this.p;
        c.stmts.push(this.stmt());
        if (this.p === p) this.p++;
      }
      cases.push(c);
    }
    this.p = close + 1;
    return { k: 'switch', e, cases };
  }

  private tryStmt(): Stmt {
    this.need('try');
    const body: Stmt = { k: 'block', stmts: this.block() };
    const catches: Extract<Stmt, { k: 'try' }>['catches'] = [];
    let fin: Stmt | null = null;
    for (;;) {
      if (this.is('on') || this.is('catch')) {
        const type = this.eat('on') ? this.type() : null;
        let name: string | null = null;
        let trace: string | null = null;
        if (this.eat('catch')) {
          this.need('(');
          name = this.name();
          if (this.eat(',') && this.ident()) trace = this.name();
          this.need(')');
        }
        catches.push({ type, name, trace, body: { k: 'block', stmts: this.block() } });
      } else if (this.eat('finally')) fin = { k: 'block', stmts: this.block() };
      else break;
    }
    return { k: 'try', body, catches, fin };
  }

  // ── patterns ──

  private pattern(): Pattern {
    let l = this.patternAnd();
    while (this.eat('||')) l = { k: 'or', l, r: this.patternAnd() };
    return l;
  }

  private patternAnd(): Pattern {
    let l = this.patternUnary();
    while (this.eat('&&')) l = { k: 'and', l, r: this.patternUnary() };
    return l;
  }

  private patternUnary(): Pattern {
    for (const op of ['==', '!=', '<=', '<', '>']) {
      if (this.eat(op)) { if (op === '>' && this.is('=')) this.p++; return { k: 'value', e: this.binary(6) }; }
    }
    let p = this.patternPrimary(false);
    for (;;) {
      if (this.eat('as')) p = { k: 'cast', p, type: this.type() };
      else if (this.is('?') || this.is('!')) this.p++;
      else return p;
    }
  }

  /** `binds`: under a `var` or `final` written in front, a bare name binds. */
  private patternPrimary(binds: boolean): Pattern {
    if (this.is('var') || this.is('final')) {
      this.p++;
      const type = this.attempt(() => { const t = this.type(); return this.nameable() && !this.is('when') && !this.is('as') ? t : null; });
      if (!type && (this.is('(') || this.is('['))) return this.patternPrimary(true);
      return { k: 'bind', name: this.name(), type };
    }
    if (this.is('const') && this.is('(', this.p + 1)) {
      this.p += 2;
      const e = this.expr();
      this.need(')');
      return { k: 'value', e };
    }
    if (this.is('(')) {
      const fields = this.patternFields(binds);
      const only = fields[0];
      if (fields.length === 1 && only && only.name === null && !this.is(',', this.p - 2)) return only.p;
      return { k: 'record', fields };
    }
    const typed = this.is('<') ? this.attempt(() => this.typeArgs()) : null;
    if (this.eat('[')) {
      const items: Array<{ rest: boolean; p: Pattern | null }> = [];
      while (!this.is(']')) {
        if (this.eat('...')) items.push({ rest: true, p: this.is(',') || this.is(']') ? null : this.sub(binds) });
        else items.push({ rest: false, p: this.sub(binds) });
        if (!this.eat(',')) break;
      }
      this.need(']');
      return { k: 'list', type: typed?.[0] ?? null, items };
    }
    if (this.eat('{')) {
      const entries: Array<[Expr, Pattern]> = [];
      while (!this.is('}')) {
        if (this.eat('...')) { this.eat(','); continue; }
        const key = this.expr();
        this.need(':');
        entries.push([key, this.sub(binds)]);
        if (!this.eat(',')) break;
      }
      this.need('}');
      return { k: 'map', targs: typed, entries };
    }
    if (this.nameable() || this.is('void')) {
      // `Foo(x: var a)`, `Foo f`, else a constant or, where names bind, a name.
      const object = this.attempt(() => {
        const type = this.namedType();
        return this.is('(') ? { k: 'object' as const, type, fields: this.patternFields(binds) } : null;
      });
      if (object) return object;
      const bind = this.attempt(() => {
        const type = this.type();
        if (!this.nameable() || this.is('when') || this.is('as')) return null;
        return { k: 'bind' as const, name: this.name(), type };
      });
      if (bind) return bind;
      if (binds && !this.is('.', this.p + 1)) return { k: 'bind', name: this.name(), type: null };
    }
    return { k: 'value', e: this.binary(6) };
  }

  private sub(binds: boolean): Pattern { return binds ? this.patternPrimary(true) : this.pattern(); }

  private patternFields(binds: boolean): PatternField[] {
    const fields: PatternField[] = [];
    this.need('(');
    while (!this.is(')')) {
      let name: string | null = null;
      if (this.ident() && this.is(':', this.p + 1)) { name = this.name(); this.p++; } else if (this.eat(':')) name = '';
      const p = this.sub(binds);
      // `:final x` names the field as the variable.
      if (name === '') name = bound(p);
      fields.push({ name, p });
      if (!this.eat(',')) break;
    }
    this.need(')');
    return fields;
  }

  // ── expressions ──

  private args(): Arg[] {
    const out: Arg[] = [];
    const close = this.t.match[this.p]!;
    this.need('(');
    while (this.p < (close || this.t.n) && !this.is(')')) {
      const p = this.p;
      try {
        const name = this.ident() && this.is(':', this.p + 1) ? this.name() : null;
        if (name !== null) this.p++;
        out.push({ name, e: this.expr() });
        if (!this.is(',') && !this.is(')')) throw new Unreadable(`argument at ${this.at()}`);
      } catch (e) {
        if (!(e instanceof Unreadable) || !close) throw e;
        // The next argument, past the one that could not be read.
        this.p = p;
        while (this.p < close && !this.is(',')) this.p = this.t.match[this.p] ? this.t.match[this.p]! + 1 : this.p + 1;
        out.push({ name: null, e: { k: 'bad' } });
      }
      if (!this.eat(',')) break;
    }
    this.need(')');
    return out;
  }

  expr(): Expr {
    if (this.eat('throw')) return { k: 'throw', e: this.expr() };
    const l = this.conditional();
    const op = this.assignOp();
    if (op) return { k: 'assign', op, l, r: this.expr() };
    return this.cascades(l);
  }

  private cascades(on: Expr): Expr {
    if (!this.is('..') && !this.is('?..')) return on;
    const sections: Expr[] = [];
    while (this.is('..') || this.is('?..')) {
      this.p++;
      let e: Expr = { k: 'target' };
      if (this.is('[')) { this.p++; const i = this.expr(); this.need(']'); e = { k: 'index', on: e, e: i }; } else e = { k: 'get', on: e, name: this.name() };
      e = this.selectors(e, this.at());
      const op = this.assignOp();
      if (op) e = { k: 'assign', op, l: e, r: this.exprNoCascade() };
      sections.push(e);
    }
    return { k: 'cascade', on, sections };
  }

  private exprNoCascade(): Expr {
    if (this.eat('throw')) return { k: 'throw', e: this.exprNoCascade() };
    const l = this.conditional();
    const op = this.assignOp();
    return op ? { k: 'assign', op, l, r: this.exprNoCascade() } : l;
  }

  private assignOp(): string | null {
    if (this.is('>')) {
      // `>>=`, `>>>=`
      let q = this.p;
      while (this.is('>', q) && this.adjacent(q)) q++;
      if (q > this.p + 1 && this.is('=', q)) { const op = this.src.slice(this.at(), this.t.end[q]!); this.p = q + 1; return op; }
      return null;
    }
    const s = this.t.kind[this.p] === T.Punct ? this.text() : '';
    if (!ASSIGN.has(s) || this.done()) return null;
    this.p++;
    return s;
  }

  private conditional(): Expr {
    const c = this.binary(1);
    if (!this.is('?')) return c;
    this.p++;
    const a = this.exprNoCascade();
    this.need(':');
    return { k: 'cond', c, a, b: this.exprNoCascade() };
  }

  private binaryOp(): { op: string; next: number } | null {
    if (this.done() || this.t.kind[this.p] !== T.Punct) return null;
    if (this.is('>')) {
      let q = this.p;
      while (this.is('>', q + 1) && this.adjacent(q)) q++;
      const n = q - this.p + 1;
      if (this.is('=', q + 1) && this.adjacent(q)) return n === 1 ? { op: '>=', next: q + 2 } : null;
      // `>==`: a `>` and an `==`
      return { op: '>'.repeat(n), next: q + 1 };
    }
    const op = this.text();
    return BINARY[op] ? { op, next: this.p + 1 } : null;
  }

  private binary(min: number): Expr {
    let l = this.unary();
    for (;;) {
      if (min <= 5 && this.is('is')) {
        this.p++;
        const not = this.eat('!');
        const type = this.testedType();
        l = { k: 'is', e: l, type, not };
        continue;
      }
      if (min <= 5 && this.is('as')) { this.p++; l = { k: 'as', e: l, type: this.testedType() }; continue; }
      const op = this.binaryOp();
      if (!op || BINARY[op.op]! < min) return l;
      this.p = op.next;
      l = { k: 'binary', op: op.op, l, r: this.binary(BINARY[op.op]! + 1) };
    }
  }

  /** The type after `is` and `as`, whose `?` may belong to a conditional (`x is A ? 1 : 2`). */
  private testedType(): TypeSyn {
    const t = this.is('(') ? this.recordType()
      : this.is('Function') && (this.is('(', this.p + 1) || this.is('<', this.p + 1)) ? this.fnType(null) : this.namedType();
    if (!this.is('?')) return this.is('Function') && this.is('(', this.p + 1) ? this.fnType(t) : t;
    const q = this.p + 1;
    if (q >= this.t.n || this.is(')', q) || this.is(',', q) || this.is(';', q) || this.is(']', q) || this.is('}', q) || this.is(':', q) || this.is('?', q)
      || this.is('??', q) || this.is('&&', q) || this.is('||', q) || this.is('..', q) || this.is('==', q) || this.is('!=', q) || this.is('=>', q)) this.p++;
    else if (this.is('Function', q) && this.is('(', q + 1)) { this.p++; return this.fnType(t); }
    return t;
  }

  private unary(): Expr {
    if (this.t.kind[this.p] === T.Punct) {
      for (const op of ['!', '-', '~', '++', '--']) {
        if (this.is(op)) { this.p++; return { k: 'unary', op, e: this.unary() }; }
      }
    }
    if (this.is('await') && !this.endsExpr(this.p + 1)) { this.p++; return { k: 'await', e: this.unary() }; }
    const from = this.at();
    let e = this.selectors(this.primary0(), from);
    while (this.is('++') || this.is('--')) { this.p++; e = { k: 'unary', op: '', e }; }
    return e;
  }

  private endsExpr(i: number): boolean {
    return i >= this.t.n || (this.t.kind[i] === T.Punct && !this.is('(', i) && !this.is('[', i) && !this.is('{', i) && !this.is('<', i) && !this.is('!', i) && !this.is('-', i) && !this.is('.', i));
  }

  private selectors(e: Expr, from: number): Expr {
    for (;;) {
      if (this.is('.') || this.is('?.')) {
        if (!this.ident(this.p + 1)) return e;
        this.p++;
        e = { k: 'get', on: e, name: this.name() };
      } else if (this.is('!') && !this.is('=', this.p + 1)) this.p++;
      else if (this.is('(')) {
        const at = this.at();
        e = { k: 'call', on: e, targs: null, args: this.args(), at, from };
      } else if (this.is('[') || (this.is('?') && this.is('[', this.p + 1) && this.adjacent(this.p) && this.adjacent(this.p - 1) && this.indexFollows())) {
        this.eat('?');
        this.p++;
        const i = this.expr();
        this.need(']');
        e = { k: 'index', on: e, e: i };
      } else if (this.is('<') && (e.k === 'id' || e.k === 'get' || e.k === 'short')) {
        const at = this.at();
        const targs = this.attempt(() => {
          const a = this.typeArgs();
          return this.done() || AFTER_TYPE_ARGS.has(this.text()) ? a : null;
        });
        if (!targs) return e;
        e = this.is('(') ? { k: 'call', on: e, targs, args: this.args(), at, from } : { k: 'inst', on: e, targs };
      } else return e;
    }
  }

  /** Whether `a?[…]` is an index and not a conditional's list, which a `:` follows. */
  private indexFollows(): boolean {
    const close = this.t.match[this.p + 1]!;
    return close > 0 && !this.is(':', close + 1);
  }

  private primary0(): Expr {
    const i = this.p;
    const kind = this.t.kind[i];
    if (this.done()) throw new Unreadable('end');
    if (kind === T.Str) return this.strings();
    if (kind === T.Num) { this.p++; return { k: 'lit', type: /^0[xX]/.test(this.text(i)) || !/[.eE]/.test(this.text(i)) ? 'int' : 'double', parts: [] }; }
    if (kind === T.Ident) {
      const w = this.text();
      switch (w) {
        case 'this': this.p++; return { k: 'this' };
        case 'super': this.p++; return { k: 'super' };
        case 'true': case 'false': this.p++; return { k: 'lit', type: 'bool', parts: [] };
        case 'null': this.p++; return { k: 'lit', type: 'Null', parts: [] };
        case 'new': case 'const': {
          const from = this.at();
          this.p++;
          if (w === 'const' && !this.ident()) return this.primary0();
          const made = this.attempt(() => this.created(from));
          if (made) return made;
          return this.primary0();
        }
        case 'switch': return this.switchExpr();
        case 'throw': this.p++; return { k: 'throw', e: this.exprNoCascade() };
      }
      if (RESERVED.has(w)) throw new Unreadable(`${w} at ${this.at()}`);
      this.p++;
      return { k: 'id', name: w };
    }
    if (this.is('(')) {
      const fn = this.attempt(() => this.closure());
      if (fn) return fn;
      const args = this.args();
      const only = args[0];
      if (args.length === 1 && only && only.name === null && !this.is(',', this.p - 2)) return only.e;
      return { k: 'record', args };
    }
    if (this.is('[') || this.is('{') || this.is('<')) {
      const fn = this.is('<') ? this.attempt(() => this.closure()) : null;
      if (fn) return fn;
      const targs = this.is('<') ? this.typeArgs() : null;
      if (this.is('[')) return { k: 'list', targs, items: this.items(']') };
      return { k: 'braces', targs, items: this.items('}') };
    }
    if (this.is('.') && this.ident(i + 1)) { this.p += 2; return { k: 'short', name: this.text(i + 1) }; }
    if (this.is('#')) {
      this.p++;
      // `#a.b`, `#+`, `#[]=`
      if (this.ident()) do this.p++; while (this.eat('.'));
      else if (this.is('[')) { this.p += 2; this.eat('='); } else { this.p++; while (this.is('=') && this.adjacent(this.p - 1)) this.p++; }
      return { k: 'lit', type: 'Symbol', parts: [] };
    }
    throw new Unreadable(`expression at ${this.at()}`);
  }

  /** `new A(…)`, `const p.A<T>.named(…)`, from past the word. */
  private created(from: number): Expr | null {
    let type = this.namedType();
    let name = '';
    if (this.eat('.')) name = this.name();
    const at = this.at();
    if (!this.is('(')) return null;
    const args = this.args();
    // `A.named(…)` and `p.A(…)` read the same; who knows the names tells them apart.
    if (name === '') return { k: 'new', type, args, at, from };
    type = type.prefix === null && type.args.length === 0 ? { ...type, prefix: type.name, name } : type;
    return type.name === name && type.prefix !== null
      ? { k: 'new', type, args, at, from }
      : { k: 'call', on: { k: 'get', on: this.typeAsExpr(type), name }, targs: null, args, at, from };
  }

  private typeAsExpr(t: TypeSyn & { k: 'name' }): Expr {
    const e: Expr = t.prefix === null ? { k: 'id', name: t.name } : { k: 'get', on: { k: 'id', name: t.prefix }, name: t.name };
    return t.args.length > 0 ? { k: 'inst', on: e, targs: t.args } : e;
  }

  private closure(): Expr | null {
    if (this.is('(')) {
      const close = this.t.match[this.p]!;
      const n = close + 1;
      if (!close || !(this.is('=>', n) || this.is('{', n) || ((this.is('async', n) || this.is('sync', n)) && (this.is('=>', n + 1) || this.is('{', n + 1) || this.is('*', n + 1))))) return null;
    }
    const tparams = this.typeParams();
    const params = this.params();
    if (!this.is('{') && !this.is('=>') && !this.is('async') && !this.is('sync')) return null;
    return { k: 'fn', fn: { tparams, params, body: this.body(), ret: null, name: null } };
  }

  private switchExpr(): Expr {
    this.need('switch');
    this.need('(');
    const e = this.expr();
    this.need(')');
    this.need('{');
    const cases: Case[] = [];
    while (!this.is('}')) {
      const pattern = this.pattern();
      const guard = this.eat('when') ? this.expr() : null;
      this.need('=>');
      cases.push({ patterns: [pattern], guard, e: this.expr(), stmts: [] });
      if (!this.eat(',')) break;
    }
    this.need('}');
    return { k: 'switch', e, cases };
  }

  private items(close: string): Item[] {
    const out: Item[] = [];
    this.p++;
    while (!this.is(close)) {
      out.push(this.item());
      if (!this.eat(',')) break;
    }
    this.need(close);
    return out;
  }

  private item(): Item {
    if (this.eat('...') || this.eat('...?')) return { k: 'spread', e: this.expr() };
    if (this.is('if') && this.is('(', this.p + 1)) {
      this.p++;
      const c = this.cond();
      const then = this.item();
      return { k: 'if', c, then, else: this.eat('else') ? this.item() : null };
    }
    const isAwait = this.is('await') && this.is('for', this.p + 1);
    if (isAwait) this.p++;
    if (this.is('for') && this.is('(', this.p + 1)) {
      this.p++;
      const head = this.forHead(isAwait);
      return { k: 'for', head, body: this.item() };
    }
    this.eat('?'); // `?x`: left out when null
    const e = this.expr();
    if (this.eat(':')) { this.eat('?'); return { k: 'entry', key: e, value: this.expr() }; }
    return { k: 'item', e };
  }

  /** Adjacent literals are one string; the code in its interpolations is read here. */
  private strings(): Expr {
    const parts: Expr[] = [];
    while (!this.done() && this.t.kind[this.p] === T.Str) {
      const from = this.at();
      const to = this.t.end[this.p]!;
      this.p++;
      if (this.src.charCodeAt(from) === 114) continue;
      for (let i = this.src.indexOf('$', from); i >= 0 && i < to; i = this.src.indexOf('$', i)) {
        let back = 0;
        while (this.src.charCodeAt(i - 1 - back) === 92) back++;
        if (back % 2 === 1) { i++; continue; }
        if (this.src[i + 1] === '{') {
          const end = interpolationEnd(this.src, i + 2, to);
          try {
            parts.push(new DartParser(this.src, i + 2, end - 1).expr());
          } catch (e) {
            if (!(e instanceof Unreadable)) throw e;
          }
          i = end;
        } else {
          IDENT.lastIndex = i + 1;
          const m = IDENT.exec(this.src);
          if (m) parts.push(m[0] === 'this' ? { k: 'this' } : { k: 'id', name: m[0].replace(/\$.*$/, '') });
          i += 1 + (m ? m[0].length : 0);
        }
      }
    }
    return { k: 'lit', type: 'String', parts };
  }
}

/** The name a pattern binds, seen through casts and checks. */
function bound(p: Pattern): string | null {
  return p.k === 'bind' ? p.name : p.k === 'cast' ? bound(p.p) : p.k === 'and' || p.k === 'or' ? bound(p.l) ?? bound(p.r) : null;
}

/** What `src` declares. */
export function parseDartFile(src: string): FileSyntax {
  return new DartParser(src).file();
}

/** A function's defaults, initializers and body, from FnDecl.body; null when it can't be read. */
export function parseDartBody(src: string, range: readonly [number, number]): { defaults: Expr[]; inits: Expr[]; body: Body } | null {
  return readable(() => new DartParser(src, range[0], range[1]).fnBody());
}

/** An initializer's value. */
export function parseDartValue(src: string, range: readonly [number, number]): Expr | null {
  return readable(() => new DartParser(src, range[0], range[1]).value());
}

/** The arguments of an enum's constant. */
export function parseDartArguments(src: string, range: readonly [number, number]): Arg[] | null {
  return readable(() => new DartParser(src, range[0], range[1]).argsOnly());
}

function readable<R>(f: () => R): R | null {
  try {
    return f();
  } catch (e) {
    if (unreadable(e)) return null;
    throw e;
  }
}
