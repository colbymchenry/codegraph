/**
 * A small reader of Go source for resolution: what a file declares, with the
 * types as written, and, asked for one at a time, the statements of a function
 * body, enough to follow the types of values through it (./infer.ts).
 *
 * It reads programs that compile. What it can't read becomes a `bad` node or
 * a declaration left out, never an error: the calls in it stay with the name
 * strategies. A call keeps the offset its text starts at, which is where the
 * extractors place the reference.
 *
 * Each token is read a bounded number of times, and a function's body is only
 * skipped over until it is asked for, so a file costs in proportion to its
 * size (docs/design/large-file-performance.md).
 */

// ───────────────────────────── the tree ─────────────────────────────

/** An expression or a type: Go tells them apart by what the names mean. `at` is where its text starts. */
export type Expr =
  | { k: 'id'; at: number; name: string }
  | { k: 'lit'; at: number }
  | { k: 'sel'; at: number; x: Expr; name: string }
  /** `spread`: its last argument is `xs...`. */
  | { k: 'call'; at: number; f: Expr; args: Expr[]; spread: boolean }
  /** `x[i]`, and `x[T, U]` with type arguments. */
  | { k: 'index'; at: number; x: Expr; args: Expr[] }
  | { k: 'slice'; at: number; x: Expr; bounds: Expr[] }
  | { k: 'star'; at: number; x: Expr }
  | { k: 'unary'; at: number; op: string; x: Expr }
  | { k: 'binary'; at: number; op: string; x: Expr; y: Expr }
  | { k: 'paren'; at: number; x: Expr }
  /** `x.(T)`; `t` is null in a type switch's `x.(type)`. */
  | { k: 'assert'; at: number; x: Expr; t: Expr | null }
  /** `T{…}`; `t` is null where an element leaves its type out. */
  | { k: 'composite'; at: number; t: Expr | null; elements: Array<{ key: Expr | null; value: Expr }> }
  | { k: 'closure'; at: number; sig: Signature; body: Stmt[] }
  /** A slice's type or an array's. */
  | { k: 'list'; at: number; of: Expr }
  | { k: 'map'; at: number; key: Expr; of: Expr }
  | { k: 'chan'; at: number; of: Expr }
  | { k: 'func'; at: number; sig: Signature }
  | { k: 'struct'; at: number; fields: Field[] }
  | { k: 'interface'; at: number; methods: Method[]; embeds: Expr[] }
  | { k: 'bad'; at: number };

export interface Param { name: string; t: Expr }
export interface Signature { typeParams: Param[]; params: Param[]; variadic: boolean; results: Param[] }
/** A struct's field, by each of its names; an embedded one is named by its type. */
export interface Field { name: string; t: Expr; embedded: boolean }
export interface Method { name: string; at: number; sig: Signature }

export interface FuncN {
  k: 'func';
  name: string;
  /** Where the graph's node starts: `func`, or the name of an interface's method. */
  at: number;
  /** The name of the type it is a method of. */
  recv: string | null;
  /** From its `{` to past its `}`. */
  body: readonly [number, number] | null;
}
/** What a function is declared with, read when asked for: a project has far more functions than calls ask about. */
export interface FuncHead { recv: Param | null; sig: Signature }
export interface TypeN { k: 'type'; name: string; at: number; typeParams: Param[]; alias: boolean; t: Expr }
/** The names of one line of a `var` or `const`: each has the type written, or the one of its value. */
export interface ValueN { k: 'value'; names: string[]; at: number; t: Expr | null; values: readonly [number, number] | null }

export interface FileSyntax {
  pkg: string;
  imports: Array<{ name: string | null; path: string }>;
  funcs: FuncN[];
  types: TypeN[];
  values: ValueN[];
  lineStarts: Int32Array;
}

interface Define { k: 'define'; names: string[]; values: Expr[] }
export type Stmt =
  /** Expressions evaluated for no name: a call, an assignment's both sides, what is returned. */
  | { k: 'do'; xs: Expr[] }
  | Define
  | { k: 'var'; names: string[]; t: Expr | null; values: Expr[] }
  | { k: 'type'; n: TypeN }
  | { k: 'block'; body: Stmt[] }
  | { k: 'if'; init: Stmt | null; cond: Expr | null; then: Stmt[]; or: Stmt | null }
  | { k: 'for'; init: Stmt | null; cond: Expr | null; post: Stmt | null; body: Stmt[] }
  | { k: 'range'; names: string[]; define: boolean; targets: Expr[]; x: Expr; body: Stmt[] }
  | { k: 'switch'; init: Stmt | null; tag: Expr | null; clauses: Array<{ xs: Expr[]; body: Stmt[] }> }
  | { k: 'types'; init: Stmt | null; name: string | null; x: Expr; clauses: Array<{ types: Expr[]; body: Stmt[] }> }
  | { k: 'select'; clauses: Array<{ comm: Stmt | null; body: Stmt[] }> };

// ───────────────────────────── tokens ─────────────────────────────

const KEYWORDS: ReadonlySet<string> = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func', 'go', 'goto',
  'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var',
]);
/** The tokens a line break after which ends a statement. */
const ENDS_STATEMENT: ReadonlySet<string> = new Set(['id', 'lit', 'str', 'break', 'continue', 'fallthrough', 'return', '++', '--', ')', ']', '}']);
const IDENT = /[\p{L}_][\p{L}\p{Nd}_]*/uy;
const NUMBER = /(?:0[xX](?:[\da-fA-F_]|\.(?=[\da-fA-FpP]))+(?:[pP][+-]?[\d_]+)?|0[bBoO][\d_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?[\d_]+)?|\.\d[\d_]*(?:[eE][+-]?[\d_]+)?)i?/y;
const OPERATOR = /<<=|>>=|&\^=|\.\.\.|&&|\|\||<-|\+\+|--|==|!=|<=|>=|:=|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<|>>|&\^|[^]/y;
const PRECEDENCE: Readonly<Record<string, number>> = {
  '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 3, '<=': 3, '>': 3, '>=': 3,
  '+': 4, '-': 4, '|': 4, '^': 4, '*': 5, '/': 5, '%': 5, '<<': 5, '>>': 5, '&': 5, '&^': 5,
};
const ASSIGNS: ReadonlySet<string> = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '&^=']);
/** Deeper nesting than this is read as `bad`: source that no one wrote by hand, and the stack is not endless. */
const MAX_DEPTH = 400;

/** Past the string, rune or comment that starts at `i`; `i` itself where none does. */
function skipQuoted(src: string, i: number, to: number): number {
  const c = src.charCodeAt(i);
  if (c === 96) { // `
    const end = src.indexOf('`', i + 1);
    return end < 0 ? to : end + 1;
  }
  if (c === 34 || c === 39) { // " '
    for (let j = i + 1; j < to; j++) {
      const d = src.charCodeAt(j);
      if (d === 92) j++;
      else if (d === c) return j + 1;
      else if (d === 10) return j;
    }
    return to;
  }
  if (c === 47) { // /
    const d = src.charCodeAt(i + 1);
    if (d === 47) {
      const end = src.indexOf('\n', i);
      return end < 0 ? to : end;
    }
    if (d === 42) {
      const end = src.indexOf('*/', i + 2);
      return end < 0 ? to : end + 2;
    }
  }
  return i;
}

/** A string cut from a source keeps the whole source in memory; a name outlives it. */
const own = (s: string): string => (s.length < 13 ? s : Buffer.from(s, 'utf8').toString('utf8'));

class Reader {
  /** 'id', 'lit', 'str', 'eof', ';', or the keyword or operator itself. */
  tok = '';
  start = 0;
  end: number;
  /** The name when `tok` is 'id'. */
  name = '';
  /** Below 0 in the header of an `if`, `for` or `switch`, where `T {` starts the block. */
  private level = 0;
  private depth = 0;

  constructor(private readonly src: string, from: number, private readonly to: number) {
    this.end = from;
    this.next();
  }

  next(): void {
    const { src, to } = this;
    const ends = ENDS_STATEMENT.has(this.tok);
    let i = this.end;
    for (;;) {
      if (i >= to) {
        this.start = this.end = to;
        this.tok = ends ? ';' : 'eof';
        return;
      }
      const c = src.charCodeAt(i);
      if (c === 10) {
        if (ends) { this.tok = ';'; this.start = i; this.end = i + 1; return; }
        i++;
      } else if (c === 32 || c === 9 || c === 13 || c === 0xfeff) i++;
      else if (c === 47 && (src.charCodeAt(i + 1) === 47 || src.charCodeAt(i + 1) === 42)) {
        const past = skipQuoted(src, i, to);
        // A comment over several lines is a line break.
        if (ends && src.charCodeAt(i + 1) === 42 && src.slice(i, past).includes('\n')) { this.tok = ';'; this.start = i; this.end = past; return; }
        i = past;
      } else break;
    }
    this.start = i;
    const c = src.charCodeAt(i);
    if (c === 34 || c === 96 || c === 39) {
      this.end = Math.max(i + 1, skipQuoted(src, i, to));
      this.tok = c === 39 ? 'lit' : 'str';
      return;
    }
    const d = src.charCodeAt(i + 1);
    const re = (c >= 48 && c <= 57) || (c === 46 && d >= 48 && d <= 57) ? NUMBER : (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c > 127 ? IDENT : OPERATOR;
    // Where it ends is asked for alone: what a match gives would be thrown away for each token of a project.
    re.lastIndex = i;
    this.end = re.test(src) ? re.lastIndex : i + 1;
    if (re === NUMBER) { this.tok = 'lit'; return; }
    const text = src.slice(i, this.end);
    if (re === IDENT && !KEYWORDS.has(text)) { this.tok = 'id'; this.name = text; }
    else this.tok = text;
  }

  private mark(): readonly [string, number, number, string] { return [this.tok, this.start, this.end, this.name]; }
  private reset(m: readonly [string, number, number, string]): void { [this.tok, this.start, this.end, this.name] = m; }
  /** Whether the token at hand is this one. (Asked by a method, as the compiler takes a field to stay what it was.) */
  private is(tok: string): boolean {
    return this.tok === tok;
  }

  got(tok: string): boolean {
    if (this.tok !== tok) return false;
    this.next();
    return true;
  }

  /** Past the block that starts at the current `{`, unread. */
  skipBlock(): [number, number] {
    const { src, to } = this;
    const from = this.start;
    let depth = 0;
    let i = from;
    while (i < to) {
      const c = src.charCodeAt(i);
      if (c === 123) depth++;
      else if (c === 125 && --depth === 0) { i++; break; }
      else if (c === 34 || c === 39 || c === 96 || c === 47) { i = Math.max(i + 1, skipQuoted(src, i, to)); continue; }
      i++;
    }
    this.end = i;
    this.tok = '}';
    this.next();
    return [from, i];
  }

  /** To the end of the statement or of the block around it, past what couldn't be read. */
  private recover(): void {
    let depth = 0;
    while (!this.is('eof')) {
      if (depth === 0 && (this.is(';') || this.is('}') || this.is(')'))) return;
      if (this.is('{') || this.is('(') || this.is('[')) depth++;
      else if (this.is('}') || this.is(')') || this.is(']')) depth--;
      this.next();
    }
  }

  // ── a file ──

  file(): FileSyntax {
    const out: FileSyntax = { pkg: '', imports: [], funcs: [], types: [], values: [], lineStarts: linesOf(this.src) };
    while (this.got(';'));
    if (this.got('package') && this.is('id')) { out.pkg = own(this.name); this.next(); }
    while (!this.is('eof')) {
      const at = this.start;
      if (this.is('import')) this.group(() => this.importSpec(out));
      else if (this.is('func')) { const fn = this.funcDecl(); if (fn) out.funcs.push(fn); }
      else if (this.is('type')) this.group(() => { const t = this.typeSpec(); if (t) out.types.push(t); });
      else if (this.is('var') || this.is('const')) {
        const constant = this.is('const');
        let last: ValueN | null = null;
        this.group(() => {
          const v = this.valueSpec();
          if (!v) return;
          // A constant with neither repeats the line above.
          if (constant && !v.t && !v.values && last) { v.t = last.t; v.values = last.values; }
          out.values.push((last = v));
        });
      } else this.next();
      if (this.start === at && !this.is('eof')) this.next();
    }
    return out;
  }

  /** What follows the current keyword, once or for each line in `(…)`. */
  private group(spec: () => void): void {
    this.next();
    if (!this.got('(')) { spec(); this.recover(); return; }
    while (!this.is(')') && !this.is('eof')) {
      if (this.got(';')) continue;
      const at = this.start;
      spec();
      this.recover();
      if (this.start === at) this.next();
    }
    this.got(')');
  }

  private importSpec(out: FileSyntax): void {
    let name: string | null = null;
    if (this.is('id')) { name = own(this.name); this.next(); }
    else if (this.got('.')) name = '.';
    if (!this.is('str')) return;
    out.imports.push({ name, path: own(this.src.slice(this.start + 1, this.end - 1)) });
    this.next();
  }

  private funcDecl(): FuncN | null {
    const at = this.start;
    const head = this.funcHead();
    if (!head) { this.recover(); return null; }
    return { k: 'func', name: head.name, at, recv: head.recv && (typeName(head.recv.t) ?? ''), body: this.is('{') ? this.skipBlock() : null };
  }

  /** From `func` to before its `{`. */
  funcHead(): (FuncHead & { name: string }) | null {
    this.next();
    const recv = this.is('(') ? this.params(')').list[0] ?? null : null;
    if (!this.is('id')) return null;
    const name = own(this.name);
    this.next();
    return { name, recv, sig: this.signature(true) };
  }

  private typeSpec(): TypeN | null {
    if (!this.is('id')) return null;
    const at = this.start;
    const name = own(this.name);
    this.next();
    let typeParams: Param[] = [];
    if (this.is('[') && this.startsTypeParams()) typeParams = this.params(']').list;
    const alias = this.got('=');
    return { k: 'type', name, at, typeParams, alias, t: this.type() };
  }

  /** Whether the `[` after a type's name opens its type parameters, and not an array's length. */
  private startsTypeParams(): boolean {
    const m = this.mark();
    this.next();
    let yes = false;
    if (this.is('id')) {
      this.next();
      yes = !this.is(']') && !(this.tok in PRECEDENCE) && !this.is('.') && !this.is('(');
      // `[P *T]` needs a constraint after the star; `[N *M]int` is a product, and no one's.
      if (this.is('*')) { this.next(); this.unary(); yes = this.is(',') || this.is('|'); }
    }
    this.reset(m);
    return yes;
  }

  private valueSpec(): ValueN | null {
    const at = this.start;
    const names = this.names();
    if (names.length === 0) return null;
    const t = this.is('=') || this.is(';') || this.is(')') || this.is('eof') ? null : this.type();
    if (!this.got('=')) return { k: 'value', names, at, t, values: null };
    const from = this.start;
    const last = this.list().pop();
    return { k: 'value', names, at, t, values: last ? [from, this.start] : null };
  }

  private names(): string[] {
    const names: string[] = [];
    while (this.is('id')) {
      names.push(own(this.name));
      this.next();
      if (!this.got(',')) break;
    }
    return names;
  }

  // ── types ──

  private signature(declared: boolean): Signature {
    const typeParams = declared && this.is('[') ? this.params(']').list : [];
    const { list: params, variadic } = this.is('(') ? this.params(')') : { list: [], variadic: false };
    let results: Param[] = [];
    if (this.is('(')) results = this.params(')').list;
    else if (this.startsType()) results = [{ name: '', t: this.type() }];
    return { typeParams, params, variadic, results };
  }

  private startsType(): boolean {
    switch (this.tok) {
      case 'id': case '*': case '[': case '(': case 'map': case 'chan': case 'func': case 'struct': case 'interface': case '<-': return true;
      default: return false;
    }
  }

  /** `(a, b T, c ...U)`, `(T, U)`, or type parameters in `[…]`: where one has a name, each has. */
  private params(close: ')' | ']'): { list: Param[]; variadic: boolean } {
    const read: Array<{ name: string; t: Expr | null }> = [];
    let variadic = false;
    let named = false;
    const level = this.level;
    this.level = 0;
    this.next();
    while (this.tok !== close && !this.is('eof')) {
      const at = this.start;
      if (this.got('...')) { variadic = true; read.push({ name: '', t: this.type() }); }
      else if (this.is('id')) {
        const name = own(this.name);
        const m = this.mark();
        this.next();
        if (this.is(',') || this.tok === close) read.push({ name, t: null });
        else if (this.got('...')) { variadic = named = true; read.push({ name, t: this.type() }); }
        else if (this.is('.') || (this.is('[') && close === ')' && this.instantiates([',', ')']))) {
          this.reset(m);
          read.push({ name: '', t: this.type() });
        } else { named = true; read.push({ name, t: close === ']' ? this.constraint() : this.type() }); }
      } else read.push({ name: '', t: this.type() });
      if (!this.got(',')) this.got(';');
      if (this.start === at) { this.recover(); if (this.start === at) break; }
    }
    this.level = level;
    this.got(close);
    const list: Param[] = [];
    if (named) {
      let t: Expr = { k: 'bad', at: 0 };
      for (let i = read.length - 1; i >= 0; i--) {
        if (read[i]!.t) t = read[i]!.t!;
        list.unshift({ name: read[i]!.name, t });
      }
    } else for (const r of read) list.push({ name: '', t: r.t ?? { k: 'id', at: 0, name: r.name } });
    return { list, variadic };
  }

  /** Whether the `[…]` at hand holds type arguments: with one of `after` past it, and not the type of an array's elements. */
  private instantiates(after: readonly string[]): boolean {
    const m = this.mark();
    this.next();
    let yes = false;
    if (!this.is(']') && !this.is('...')) {
      for (let depth = 1; !this.is('eof') && depth > 0; this.next()) {
        if (this.is('[')) depth++;
        else if (this.is(']')) depth--;
      }
      yes = after.includes(this.tok);
    }
    this.reset(m);
    return yes;
  }

  /** What a type parameter, or an element of an interface, may be: `~int | ~string`, `fmt.Stringer`. */
  private constraint(): Expr {
    const term = (): Expr => {
      const at = this.start;
      return this.got('~') ? { k: 'unary', at, op: '~', x: this.type() } : this.type();
    };
    let x = term();
    while (this.got('|')) x = { k: 'binary', at: x.at, op: '|', x, y: term() };
    return x;
  }

  type(): Expr {
    const at = this.start;
    if (++this.depth > MAX_DEPTH) { this.depth--; this.recover(); return { k: 'bad', at }; }
    try {
      switch (this.tok) {
        case 'id': {
          let x: Expr = { k: 'id', at, name: own(this.name) };
          this.next();
          if (this.got('.') && this.is('id')) { x = { k: 'sel', at, x, name: own(this.name) }; this.next(); }
          if (this.is('[')) {
            this.next();
            const args: Expr[] = [];
            while (!this.is(']') && !this.is('eof')) { args.push(this.type()); if (!this.got(',')) break; }
            this.got(']');
            x = { k: 'index', at, x, args };
          }
          return x;
        }
        case '*': this.next(); return { k: 'star', at, x: this.type() };
        case '(': {
          this.next();
          const x = this.type();
          this.got(')');
          return { k: 'paren', at, x };
        }
        case '[': {
          this.next();
          if (!this.is(']') && !this.got('...')) { const l = this.level; this.level = 0; this.expr(); this.level = l; }
          this.got(']');
          return { k: 'list', at, of: this.type() };
        }
        case 'map': {
          this.next();
          this.got('[');
          const key = this.type();
          this.got(']');
          return { k: 'map', at, key, of: this.type() };
        }
        case '<-': this.next(); this.got('chan'); return { k: 'chan', at, of: this.type() };
        case 'chan': this.next(); this.got('<-'); return { k: 'chan', at, of: this.type() };
        case 'func': this.next(); return { k: 'func', at, sig: this.signature(false) };
        case 'struct': return this.struct();
        case 'interface': return this.interface();
        default: return { k: 'bad', at };
      }
    } finally {
      this.depth--;
    }
  }

  private struct(): Expr {
    const at = this.start;
    const fields: Field[] = [];
    this.next();
    if (!this.got('{')) return { k: 'bad', at };
    while (!this.is('}') && !this.is('eof')) {
      if (this.got(';')) continue;
      const from = this.start;
      const embed = (t: Expr): void => { fields.push({ name: typeName(t) ?? '', t, embedded: true }); };
      if (!this.is('id')) embed(this.type());
      else {
        const m = this.mark();
        this.next();
        if (this.is('.') || this.is(';') || this.is('}') || this.is('str') || (this.is('[') && this.instantiates([';', '}', 'str']))) {
          this.reset(m);
          embed(this.type());
        } else {
          this.reset(m);
          const names = this.names();
          const t = this.type();
          for (const name of names) fields.push({ name, t, embedded: false });
        }
      }
      if (this.is('str')) this.next();
      this.recover();
      if (this.start === from) this.next();
    }
    this.got('}');
    return { k: 'struct', at, fields };
  }

  private interface(): Expr {
    const at = this.start;
    const methods: Method[] = [];
    const embeds: Expr[] = [];
    this.next();
    if (!this.got('{')) return { k: 'bad', at };
    while (!this.is('}') && !this.is('eof')) {
      if (this.got(';')) continue;
      const from = this.start;
      let method = false;
      if (this.is('id')) {
        const m = this.mark();
        this.next();
        method = this.is('(') || (this.is('[') && this.instantiates(['(']));
        this.reset(m);
      }
      if (method) {
        const name = own(this.name);
        this.next();
        methods.push({ name, at: from, sig: this.signature(true) });
      } else embeds.push(this.constraint());
      this.recover();
      if (this.start === from) this.next();
    }
    this.got('}');
    return { k: 'interface', at, methods, embeds };
  }

  // ── expressions ──

  private list(): Expr[] {
    const out = [this.expr()];
    while (this.got(',')) {
      if (this.is(')') || this.is(']') || this.is('}')) break;
      out.push(this.expr());
    }
    return out;
  }

  expr(min = 1): Expr {
    let x = this.unary();
    for (;;) {
      const p = PRECEDENCE[this.tok];
      if (p === undefined || p < min) return x;
      const op = this.tok;
      this.next();
      x = { k: 'binary', at: x.at, op, x, y: this.expr(p + 1) };
    }
  }

  private unary(): Expr {
    const at = this.start;
    if (++this.depth > MAX_DEPTH) { this.depth--; this.recover(); return { k: 'bad', at }; }
    try {
      switch (this.tok) {
        case '+': case '-': case '!': case '^': case '&': case '~': {
          const op = this.tok;
          this.next();
          return { k: 'unary', at, op, x: this.unary() };
        }
        case '<-': {
          this.next();
          if (this.is('chan')) return this.calls({ k: 'chan', at, of: (this.next(), this.type()) });
          return { k: 'unary', at, op: '<-', x: this.unary() };
        }
        case '*': this.next(); return { k: 'star', at, x: this.unary() };
        default: return this.calls(this.operand());
      }
    } finally {
      this.depth--;
    }
  }

  private operand(): Expr {
    const at = this.start;
    switch (this.tok) {
      case 'lit': case 'str': this.next(); return { k: 'lit', at };
      case 'id': {
        const name = own(this.name);
        this.next();
        return { k: 'id', at, name };
      }
      case '(': {
        const level = this.level;
        this.level = 0;
        this.next();
        const x = this.expr();
        this.level = level;
        this.got(')');
        return { k: 'paren', at, x };
      }
      case 'func': {
        this.next();
        const sig = this.signature(false);
        if (!this.is('{')) return { k: 'func', at, sig };
        const level = this.level;
        this.level = 0;
        const body = this.block();
        this.level = level;
        return { k: 'closure', at, sig, body };
      }
      case '[': case 'map': case 'chan': case 'struct': case 'interface': return this.type();
      default:
        return { k: 'bad', at };
    }
  }

  /** What follows an operand: `.name`, `(…)`, `[…]`, `.(T)`, `{…}`. */
  private calls(x: Expr): Expr {
    const at = x.at;
    for (;;) {
      switch (this.tok) {
        case '.': {
          this.next();
          if (this.is('id')) { x = { k: 'sel', at, x, name: own(this.name) }; this.next(); }
          else if (this.got('(')) {
            const t = this.got('type') ? null : this.type();
            this.got(')');
            x = { k: 'assert', at, x, t };
          } else return x;
          break;
        }
        case '(': {
          const level = this.level;
          this.level = 0;
          this.next();
          const args: Expr[] = [];
          let spread = false;
          while (!this.is(')') && !this.is('eof')) {
            const from = this.start;
            args.push(this.expr());
            if (this.got('...')) spread = true;
            if (!this.got(',') && !this.got(';') && !this.is(')')) { this.recover(); if (this.start === from) break; }
          }
          this.level = level;
          this.got(')');
          x = { k: 'call', at, f: x, args, spread };
          break;
        }
        case '[': {
          const level = this.level;
          this.level = 0;
          this.next();
          const args: Expr[] = [];
          let slice = false;
          while (!this.is(']') && !this.is('eof')) {
            if (this.got(':')) { slice = true; continue; }
            const from = this.start;
            args.push(this.expr());
            this.got(',');
            if (this.start === from) break;
          }
          this.level = level;
          this.got(']');
          x = slice ? { k: 'slice', at, x, bounds: args } : { k: 'index', at, x, args };
          break;
        }
        case '{':
          if (!this.takesBraces(x)) return x;
          x = this.composite(x, at);
          break;
        default: return x;
      }
    }
  }

  private takesBraces(x: Expr): boolean {
    switch (x.k) {
      case 'list': case 'map': case 'struct': return true;
      case 'id': case 'sel': return this.level >= 0 && (x.k === 'id' || x.x.k === 'id');
      case 'index': return this.level >= 0 && (x.x.k === 'id' || (x.x.k === 'sel' && x.x.x.k === 'id'));
      default: return false;
    }
  }

  private composite(t: Expr | null, at: number): Expr {
    const elements: Array<{ key: Expr | null; value: Expr }> = [];
    const level = this.level;
    this.level = 0;
    this.next();
    const value = (): Expr => (this.is('{') ? this.composite(null, this.start) : this.expr());
    while (!this.is('}') && !this.is('eof')) {
      const from = this.start;
      const first = value();
      elements.push(this.got(':') ? { key: first, value: value() } : { key: null, value: first });
      if (!this.got(',') && !this.got(';') && !this.is('}')) { this.recover(); if (this.start === from) break; }
    }
    this.level = level;
    this.got('}');
    return { k: 'composite', at, t, elements };
  }

  // ── statements ──

  block(): Stmt[] {
    if (!this.got('{')) return [];
    const out = this.stmts();
    this.got('}');
    return out;
  }

  private stmts(): Stmt[] {
    const out: Stmt[] = [];
    while (!this.is('}') && !this.is('eof') && !this.is('case') && !this.is('default')) {
      if (this.got(';')) continue;
      const from = this.start;
      this.stmt(out);
      if (this.start === from) this.next();
    }
    return out;
  }

  private stmt(out: Stmt[]): void {
    if (++this.depth > MAX_DEPTH) { this.depth--; this.recover(); return; }
    switch (this.tok) {
      case 'var': case 'const': {
        const constant = this.is('const');
        let t: Expr | null = null;
        this.group(() => {
          const names = this.names();
          const written = this.is('=') || this.is(';') || this.is(')') || this.is('eof') ? null : this.type();
          const values = this.got('=') ? this.list() : [];
          if (written || values.length > 0 || !constant) t = written;
          if (names.length > 0) out.push({ k: 'var', names, t, values });
        });
        break;
      }
      case 'type': this.group(() => { const n = this.typeSpec(); if (n) out.push({ k: 'type', n }); }); break;
      case '{': out.push({ k: 'block', body: this.block() }); break;
      case 'if': out.push(this.ifStmt()); break;
      case 'for': out.push(this.forStmt()); break;
      case 'switch': out.push(this.switchStmt()); break;
      case 'select': {
        this.next();
        const clauses: Array<{ comm: Stmt | null; body: Stmt[] }> = [];
        this.clauses(() => {
          const comm = this.got('default') ? null : (this.next(), this.simple());
          this.got(':');
          clauses.push({ comm, body: this.stmts() });
        });
        out.push({ k: 'select', clauses });
        break;
      }
      case 'go': case 'defer': this.next(); out.push({ k: 'do', xs: [this.expr()] }); break;
      case 'return': this.next(); if (!this.is(';') && !this.is('}')) out.push({ k: 'do', xs: this.list() }); break;
      case 'break': case 'continue': case 'goto': case 'fallthrough': this.next(); this.got('id'); break;
      default: {
        const s = this.simple();
        // `label:`
        if (this.is(':') && s.k === 'do' && s.xs.length === 1 && s.xs[0]!.k === 'id') this.next();
        else out.push(s);
      }
    }
    this.depth--;
  }

  /** An expression, an assignment, a `:=`, a send; after `for`, also a `range`, whose body is still to come. */
  private simple(ranges = false): Stmt {
    if (ranges && this.got('range')) return { k: 'range', names: [], define: false, targets: [], x: this.expr(), body: [] };
    const xs = this.list();
    if (this.got(':=')) {
      const names = xs.map((x) => (x.k === 'id' ? x.name : '_'));
      if (ranges && this.got('range')) return { k: 'range', names, define: true, targets: [], x: this.expr(), body: [] };
      return { k: 'define', names, values: this.list() };
    }
    if (ASSIGNS.has(this.tok)) {
      this.next();
      if (ranges && this.got('range')) return { k: 'range', names: [], define: false, targets: xs, x: this.expr(), body: [] };
      return { k: 'do', xs: [...xs, ...this.list()] };
    }
    if (this.got('<-')) return { k: 'do', xs: [...xs, this.expr()] };
    if (!this.got('++')) this.got('--');
    return { k: 'do', xs };
  }

  private header<R>(read: () => R): R {
    const level = this.level;
    this.level = -1;
    const r = read();
    this.level = level;
    return r;
  }

  private ifStmt(): Stmt {
    this.next();
    const { init, cond } = this.header(() => {
      const first = this.is(';') ? null : this.simple();
      return this.got(';') ? { init: first, cond: this.is('{') ? null : this.simple() } : { init: null, cond: first };
    });
    const then = this.block();
    let or: Stmt | null = null;
    if (this.got('else')) or = this.is('if') ? this.ifStmt() : { k: 'block', body: this.block() };
    return { k: 'if', init, cond: cond?.k === 'do' ? cond.xs[0] ?? null : null, then, or };
  }

  private forStmt(): Stmt {
    this.next();
    const head = this.header((): Stmt => {
      if (this.is('{')) return { k: 'for', init: null, cond: null, post: null, body: [] };
      const first = this.is(';') ? null : this.simple(true);
      if (first?.k === 'range') return first;
      if (!this.got(';')) return { k: 'for', init: null, cond: first?.k === 'do' ? first.xs[0] ?? null : null, post: null, body: [] };
      const cond = this.is(';') ? null : this.expr();
      this.got(';');
      return { k: 'for', init: first, cond, post: this.is('{') ? null : this.simple(), body: [] };
    });
    if (head.k === 'range' || head.k === 'for') head.body = this.block();
    return head;
  }

  private switchStmt(): Stmt {
    this.next();
    const { init, tag } = this.header((): { init: Stmt | null; tag: Stmt | null } => {
      if (this.is('{')) return { init: null, tag: null };
      const first = this.is(';') ? null : this.simple();
      return this.got(';') ? { init: first, tag: this.is('{') ? null : this.simple() } : { init: null, tag: first };
    });
    const value = tag?.k === 'define' ? tag.values[0] : tag?.k === 'do' ? tag.xs[0] : undefined;
    const clauses: Array<{ xs: Expr[]; body: Stmt[] }> = [];
    const types = value?.k === 'assert' && value.t === null;
    this.clauses(() => {
      let xs: Expr[] = [];
      if (!this.got('default')) { this.next(); xs = types ? this.typeList() : this.list(); }
      this.got(':');
      clauses.push({ xs, body: this.stmts() });
    });
    if (types) return { k: 'types', init, name: tag!.k === 'define' ? tag.names[0]! : null, x: value.x, clauses: clauses.map((c) => ({ types: c.xs, body: c.body })) };
    return { k: 'switch', init, tag: value ?? null, clauses };
  }

  private typeList(): Expr[] {
    const out = [this.type()];
    while (this.got(',')) out.push(this.type());
    return out;
  }

  private clauses(read: () => void): void {
    this.got('{');
    while (!this.is('}') && !this.is('eof')) {
      const from = this.start;
      if (this.is('case') || this.is('default')) read();
      if (this.start === from) this.next();
    }
    this.got('}');
  }
}

/** The name a type is known by: `Writer` for `*io.Writer` and `Box[int]`. */
export function typeName(t: Expr): string | null {
  switch (t.k) {
    case 'id': case 'sel': return t.name;
    case 'star': case 'paren': case 'index': return typeName(t.x);
    default: return null;
  }
}

function linesOf(src: string): Int32Array {
  const starts = [0];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) starts.push(i + 1);
  return Int32Array.from(starts);
}

/**
 * What a file declares, part by part, without the bodies of its functions and
 * its comments: what the types of other files' values can be read from.
 */
export function goDeclarations(src: string): string[] {
  const parts: string[] = [];
  let rest = '';
  let past = 0;
  for (const fn of parseGoFile(src).funcs) {
    const end = fn.body?.[0] ?? (src.indexOf('\n', fn.at) + 1 || src.length);
    parts.push(src.slice(fn.at, end).trim());
    rest += src.slice(past, fn.at);
    past = fn.body?.[1] ?? end;
  }
  rest += src.slice(past);
  parts.push(rest.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !/^\/\/(?!go:build)/.test(l)).join('\n'));
  return parts;
}

export const parseGoFile = (src: string): FileSyntax => new Reader(src, 0, src.length).file();
/** What the function whose `func` is at `at` is declared with. */
export const parseGoHead = (src: string, at: number): FuncHead | null => new Reader(src, at, src.length).funcHead();
/** The statements of the body at `range`. */
export const parseGoBody = (src: string, range: readonly [number, number]): Stmt[] => new Reader(src, range[0], range[1]).block();
/** The values a `var` or `const` line gives its names. */
export const parseGoValues = (src: string, range: readonly [number, number]): Expr[] => {
  const r = new Reader(src, range[0], range[1]);
  const out = [r.expr()];
  while (r.got(',')) out.push(r.expr());
  return out;
};
