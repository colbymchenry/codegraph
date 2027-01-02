/**
 * The types of the values in one body of Dart code, followed through its
 * statements the way the language does: declared and inferred variables, what
 * an `is` or a pattern has shown of a variable, closures whose parameters have
 * the types of the place they are passed to, and generic calls by their
 * arguments. What comes out is where each call goes (`calls`).
 *
 * A type that can't be told makes the calls on it unknown, never an error.
 */
import { OUTSIDE, type Body, type Cls, type DartFile, type Entity, type Fn, type Var } from './project';
import type { Arg, Body as Code, Case, Closure, Cond, Expr, ForHead, Item, Pattern, Stmt, TypeParam, TypeSyn } from './syntax';
import { DYNAMIC, inside, NEVER, UNKNOWN, VOID, type DartTypes, type Env, type FnTy, type Found, type ParamTy, type Subst, type Ty } from './types';

/**
 * Where a call goes: a function, a class whose unnamed constructor it runs, or
 * the getter or constant that holds what is called (`Provider.autoDispose(…)`);
 * `none` for one that leaves the project or goes through a value; undefined
 * where the types don't say.
 */
export interface CallTarget {
  readonly name: string;
  readonly to: Fn | Cls | Var | 'none' | undefined;
  readonly sure: boolean;
  /** Called on a value, by a path (`A.b()`, `p.f()`), or by its name alone. */
  readonly how: 'method' | 'path' | 'name';
  /** Written in a cascade, `x..f()`: a name with nothing in front of it, and no function in scope. */
  readonly cascade?: boolean;
  /** The other files that say so. */
  readonly from?: readonly string[];
}

interface Local { ty: Ty; readonly id: number; fn: Closure | null; /** The files its type was read from. */ readonly from: Set<string> }
interface Returns { readonly tys: Ty[]; readonly want: Ty | null; readonly from: Set<string> }
type Scope = Map<string, Local>;
/** What has been shown of variables since they were declared, by `id` and the fields read from there. */
type Facts = Map<string, Ty>;

/** What a name or a path stands for. */
type Ref =
  /** `by` is the getter or constant it was read from. */
  | { k: 'value'; ty: Ty; by?: Fn | Var; /** A member of a dynamic value. */ loose?: boolean }
  | { k: 'type'; ty: Ty; cls: Cls | null }
  | { k: 'prefix'; name: string }
  | { k: 'fn'; fn: Fn; args: readonly Ty[]; how: CallTarget['how']; sure: boolean }
  | { k: 'made'; cls: Cls; args: readonly Ty[] | null; fn: Fn | null }
  | { k: 'local'; local: Local }
  /** Outside the project; `on` is the value it was read from. */
  | { k: 'out'; how: CallTarget['how']; on?: Ty; name?: string }
  | { k: '?'; how: CallTarget['how'] };

const OUT: Ty = { k: 'out', name: '' };
const COMPARES: ReadonlySet<string> = new Set(['==', '!=', '<', '>', '<=', '>=', '&&', '||']);

export class Inference {
  /** By where a call's arguments start, and for one of a constructor also by where it starts itself. */
  readonly calls = new Map<number, CallTarget>();
  readonly made = new Map<number, CallTarget>();
  private scopes: Scope[] = [new Map()];
  private facts: Facts = new Map();
  /** Whether this point is never reached. */
  private dead = false;
  private ids = 0;
  private env: Env;
  private readonly file: DartFile;
  private readonly cls: Cls | null;
  private readonly isStatic: boolean;
  private readonly self: Ty;
  /** The values a closure returns or yields, and what is asked of them. */
  private returns: Returns = { tys: [], want: null, from: new Set() };
  private cascaded: { ty: Ty; from: ReadonlySet<string> } = { ty: UNKNOWN, from: new Set() };
  /** Whether the names in the pattern at hand are variables that are there already. */
  private setting = false;

  constructor(private readonly t: DartTypes, private readonly body: Body) {
    this.file = body.file;
    this.cls = body.cls;
    this.env = body.of ? t.envOfEntry(body.of) : body.cls ? t.envOf(body.cls) : t.envOfFile(body.file);
    const n = body.of?.n;
    this.isStatic = !body.cls || !n || (n.static && !(n.k === 'fn' && n.what === 'constructor'));
    this.self = body.cls ? t.self(body.cls) : UNKNOWN;
  }

  // ── what is read ──

  function(code: { defaults: Expr[]; inits: Expr[]; body: Code }): void {
    const fn = this.body.of as Fn;
    const sig = this.t.sig(fn);
    for (const e of code.defaults) this.expr(e, null);
    fn.n.params.forEach((p, i) => this.declare(p.name, sig.params[i]?.ty ?? UNKNOWN));
    for (const e of code.inits) this.initializer(e);
    // In the body `x` is the field that `this.x` set.
    for (const p of fn.n.params) if (p.of === 'this') this.scopes[0]!.delete(p.name);
    const made = fn.n.what === 'constructor';
    this.returns = { tys: [], want: made ? null : this.returned(sig.ret, code.body.flavor), from: new Set() };
    this.code(code.body);
  }

  value(e: Expr): Ty {
    const v = this.body.of as Var;
    const made = this.cls?.d.primary && !v.n.static ? this.t.static(this.cls, this.cls.d.primary.name) : undefined;
    if (made?.k === 'fn') this.t.sig(made).params.forEach((p, i) => this.declare(made.n.params[i]!.name, p.ty));
    return this.expr(e, v.n.type ? this.t.varType(v) : null);
  }

  /** An enum constant's arguments. */
  constants(args: readonly Arg[]): void {
    const made = this.cls && this.t.static(this.cls, '');
    this.args(args, made?.k === 'fn' ? this.t.sig(made).params : null, null);
  }

  /** `super(…)`, `this.named(…)` and `x = …` before a constructor's body. */
  private initializer(e: Expr): void {
    if (e.k === 'assign' && e.op === '=') {
      const name = e.l.k === 'id' ? e.l.name : e.l.k === 'get' && e.l.on.k === 'this' ? e.l.name : '';
      const field = this.cls?.inst.get(name)?.find((x) => x.k === 'var');
      this.expr(e.r, field ? this.t.varType(field as Var) : null);
      return;
    }
    if (e.k === 'call') {
      const on = e.on.k === 'get' ? e.on.on : e.on;
      const name = e.on.k === 'get' ? e.on.name : '';
      if (on.k === 'this' || on.k === 'super') {
        const d = this.cls?.d;
        const up = on.k === 'this' ? this.self : d?.super ? this.t.type(d.super, this.env) : UNKNOWN;
        if (up.k !== 'cls') {
          this.call(e.at, { name, to: up.k === 'out' ? 'none' : undefined, sure: true, how: 'path' });
          this.args(e.args, null, null);
          return;
        }
        this.construct(e, up.cls, up.args, this.t.static(up.cls, name), null, name);
        return;
      }
    }
    this.expr(e, null);
  }

  private code(b: Code): void {
    if (b.e) this.gives(this.expr(b.e, this.returns.want));
    else this.stmts(b.stmts ?? []);
  }

  /** Notes what the closure at hand returns or yields. */
  private gives(ty: Ty): void {
    this.returns.tys.push(ty);
    this.reading(this.returns.from, this.t.reads);
  }

  private reading(into: Set<string>, from: ReadonlySet<string>): void { for (const path of from) into.add(path); }

  /** What `return` and `yield` give in a function that returns `ret`. */
  private returned(ret: Ty, flavor: Code['flavor']): Ty | null {
    if (ret.k === '?' || ret.k === 'dynamic') return null;
    if (flavor === '') return ret;
    const of = flavor === 'async' ? this.t.asCore(ret, 'Future') ?? this.t.asCore(ret, 'FutureOr') : this.t.asCore(ret, flavor === 'sync*' ? 'Iterable' : 'Stream');
    return of?.[0] ?? null;
  }

  // ── scopes and facts ──

  private declare(name: string, ty: Ty, fn: Closure | null = null): Local {
    const l: Local = { ty, id: this.ids++, fn, from: new Set(this.t.reads) };
    if (name !== '' && name !== '_') this.scopes[this.scopes.length - 1]!.set(name, l);
    return l;
  }

  private local(name: string): Local | null {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const l = this.scopes[i]!.get(name);
      if (l) { this.reading(this.t.reads, l.from); return l; }
    }
    return null;
  }

  private scoped<R>(f: () => R): R {
    this.scopes.push(new Map());
    try { return f(); } finally { this.scopes.pop(); }
  }

  /**
   * The key facts about `e` go by: a local, or a private field of one or of
   * `this`. What another library could override as a getter shows nothing.
   */
  private place(e: Expr): string | null {
    if (e.k === 'id') {
      const l = this.local(e.name);
      return l ? String(l.id) : this.cls && !this.isStatic && e.name.startsWith('_') && this.cls.inst.has(e.name) ? `this.${e.name}` : null;
    }
    if (e.k === 'this') return 'this';
    if (e.k === 'get' && e.name.startsWith('_')) { const on = this.place(e.on); return on && `${on}.${e.name}`; }
    return null;
  }

  private shown(e: Expr, ty: Ty): void {
    const at = this.place(e);
    if (!at) return;
    this.facts = new Map(this.facts);
    const had = this.facts.get(at);
    // `is A` of what is a B already leaves it a B, unless that says more.
    const now = had ?? (e.k === 'id' ? this.local(e.name)?.ty : undefined);
    if (now && now.k !== '?' && now.k !== 'dynamic' && (this.t.isA(now, ty) === true || (now.k !== 'out' && this.t.isA(ty, now) === false))) return;
    this.facts.set(at, ty);
  }

  private forget(e: Expr): void {
    const at = this.place(e);
    if (!at) return;
    const facts = new Map(this.facts);
    for (const k of facts.keys()) if (k === at || k.startsWith(`${at}.`)) facts.delete(k);
    this.facts = facts;
  }

  private both(a: Facts, b: Facts): Facts {
    if (a === b) return a;
    const out: Facts = new Map();
    for (const [k, v] of a) { const w = b.get(k); if (w && (w === v || this.t.isA(v, w))) out.set(k, w); else if (w && this.t.isA(w, v)) out.set(k, v); }
    return out;
  }

  /** Reads a condition, and says what holds after it where it is true and where it is false. */
  private test(e: Expr): { yes: Facts; no: Facts } {
    if (e.k === 'unary' && e.op === '!') { const r = this.test(e.e); return { yes: r.no, no: r.yes }; }
    if (e.k === 'binary' && (e.op === '&&' || e.op === '||')) {
      const l = this.test(e.l);
      const and = e.op === '&&';
      this.facts = and ? l.yes : l.no;
      const r = this.test(e.r);
      return and ? { yes: r.yes, no: this.both(l.no, r.no) } : { yes: this.both(l.yes, r.yes), no: r.no };
    }
    if (e.k === 'is') {
      this.expr(e.e, null);
      const before = this.facts;
      this.shown(e.e.k === 'assign' ? e.e.l : e.e, this.t.type(e.type, this.env));
      const after = this.facts;
      return e.not ? { yes: before, no: after } : { yes: after, no: before };
    }
    this.expr(e, this.t.core('bool'));
    return { yes: this.facts, no: this.facts };
  }

  private cond(c: Cond): { yes: Facts; no: Facts } {
    if (!c.pattern) return this.test(c.e);
    const ty = this.expr(c.e, null);
    const no = this.facts;
    this.match(c.pattern, ty, c.e);
    if (c.guard) this.facts = this.test(c.guard).yes;
    return { yes: this.facts, no };
  }

  // ── statements ──

  private stmts(list: readonly Stmt[]): void { this.scoped(() => { for (const s of list) this.stmt(s); }); }

  /** Runs `then` and `other` from their own facts, and goes on with what both leave. */
  private branch(yes: Facts, no: Facts, then: () => void, other: (() => void) | null): void {
    const dead = this.dead;
    this.facts = yes;
    this.dead = dead;
    then();
    const a = this.facts;
    const aDead = this.dead;
    this.facts = no;
    this.dead = dead;
    other?.();
    if (this.dead) { this.facts = a; this.dead = aDead; } else if (!aDead) this.facts = this.both(a, this.facts);
  }

  private stmt(s: Stmt): void {
    const outer = this.t.reads;
    this.t.reads = new Set();
    this.run(s);
    this.t.reads = outer;
  }

  private run(s: Stmt): void {
    switch (s.k) {
      case 'var': {
        const ty = s.type ? this.t.type(s.type, this.env) : null;
        for (const v of s.vars) {
          const init = v.init ? this.expr(v.init, ty) : null;
          const l = this.declare(v.name, ty ?? (init ? (init.k === 'never' ? DYNAMIC : init) : DYNAMIC));
          // `Object x = A()` doesn't make it an A; `final x; x = A()` does.
          if (!ty && !init) l.ty = UNKNOWN;
        }
        return;
      }
      case 'pattern': this.setting = s.set; this.bind(s.pattern, this.expr(s.e, null)); this.setting = false; return;
      case 'expr': { const ty = this.expr(s.e, null); if (s.e.k === 'throw' || (ty.k === 'never' && s.e.k === 'call')) this.dead = true; return; }
      case 'block': this.stmts(s.stmts); return;
      case 'if': this.scoped(() => {
        const r = this.cond(s.c);
        const other = s.else;
        this.branch(r.yes, r.no, () => this.scoped(() => this.stmt(s.then)), other && (() => this.scoped(() => this.stmt(other))));
      }); return;
      case 'for': this.scoped(() => {
        const before = this.facts;
        this.head(s.head);
        this.scoped(() => this.stmt(s.body));
        if (s.head.k === 'loop') for (const e of s.head.step) this.expr(e, null);
        this.facts = this.both(before, this.facts);
        this.dead = false;
      }); return;
      case 'while': {
        const before = this.facts;
        if (s.first) { this.scoped(() => this.stmt(s.body)); this.dead = false; this.facts = this.test(s.c).no; return; }
        const r = this.test(s.c);
        this.facts = r.yes;
        this.scoped(() => this.stmt(s.body));
        this.dead = false;
        this.facts = this.both(before, r.no);
        return;
      }
      case 'switch': {
        const ty = this.expr(s.e, null);
        const before = this.facts;
        let after: Facts | null = null;
        let open = false;
        for (const c of s.cases) {
          this.facts = before;
          this.dead = false;
          this.scoped(() => { this.case(c, ty, s.e); for (const x of c.stmts) this.stmt(x); });
          const left = c.stmts[c.stmts.length - 1]?.k === 'leave';
          if (!this.dead || left) { open = true; after = after ? this.both(after, this.facts) : this.facts; }
        }
        this.dead = false;
        this.facts = open ? this.both(before, after!) : before;
        return;
      }
      case 'try': {
        const before = this.facts;
        this.scoped(() => this.stmt(s.body));
        let dead = this.dead;
        for (const c of s.catches) {
          this.facts = before;
          this.dead = false;
          this.scoped(() => {
            if (c.name) this.declare(c.name, c.type ? this.t.type(c.type, this.env) : this.t.core('Object'));
            if (c.trace) this.declare(c.trace, this.t.core('StackTrace'));
            this.stmt(c.body);
          });
          dead &&= this.dead;
        }
        this.facts = before;
        this.dead = false;
        if (s.fin) this.stmt(s.fin);
        this.dead ||= dead;
        return;
      }
      case 'return':
        if (s.e) this.gives(this.expr(s.e, this.returns.want));
        this.dead = true;
        return;
      case 'yield': {
        const ty = this.expr(s.e, s.star ? null : this.returns.want);
        this.gives(s.star ? (this.t.asCore(ty, 'Iterable') ?? this.t.asCore(ty, 'Stream'))?.[0] ?? UNKNOWN : ty);
        return;
      }
      case 'fn': {
        const l = this.declare(s.fn.name!, UNKNOWN, s.fn);
        l.ty = this.closure(s.fn, null, l);
        return;
      }
      case 'leave': this.dead = true;
    }
  }

  private head(h: ForHead): void {
    if (h.k === 'loop') {
      if (h.init) { if (h.init.k === 'block') for (const s of h.init.stmts) this.stmt(s); else this.stmt(h.init); }
      if (h.c) this.facts = this.test(h.c).yes;
      return;
    }
    const want = h.type ? this.t.type(h.type, this.env) : null;
    const ty = this.expr(h.e, want && this.t.core(h.await ? 'Stream' : 'Iterable', want));
    const each = this.each(ty, h.await);
    if (h.pattern) this.bind(h.pattern, each);
    else if (h.name) {
      // `for (x in xs)` may use a variable that is there.
      if (want || !this.local(h.name) || !h.type) this.declare(h.name, want ?? each);
    }
  }

  private each(ty: Ty, isAwait: boolean): Ty {
    if (ty.k === 'dynamic') return DYNAMIC;
    return this.t.asCore(ty, isAwait ? 'Stream' : 'Iterable')?.[0] ?? UNKNOWN;
  }

  private case(c: Case, ty: Ty, on: Expr): void {
    for (const p of c.patterns) this.match(p, ty, c.patterns.length === 1 ? on : null);
    if (c.guard) this.facts = this.test(c.guard).yes;
  }

  // ── patterns ──

  private bind(p: Pattern, ty: Ty): void { this.match(p, ty, null); }

  /** Binds what `p` names, for a value of type `ty`; `on` is the expression the value was read from, which then is what was matched. */
  private match(p: Pattern, ty: Ty, on: Expr | null): void {
    const t = this.t;
    switch (p.k) {
      case 'bind': {
        if (this.setting) {
          const l = this.local(p.name);
          if (l && l.ty.k === '?') this.settle(l, ty); else this.forget({ k: 'id', name: p.name });
          return;
        }
        const own = p.type ? t.type(p.type, this.env) : null;
        if (own && on) this.shown(on, own);
        const l = p.name === '_' ? null : this.scopes[this.scopes.length - 1]!.get(p.name);
        // Both sides of an `||` bind the same names.
        if (!l) this.declare(p.name, own ?? ty); else this.settle(l, own ?? ty);
        return;
      }
      case 'object': {
        let own = t.type(p.type, this.env);
        // `Ok(value: var v)` of a Result<int> is an Ok<int>.
        if (own.k === 'cls' && p.type.args.length === 0 && own.cls.d.tparams.length > 0) own = this.narrowed(own.cls, ty);
        if (on) this.shown(on, own);
        for (const f of p.fields) this.match(f.p, f.name === null ? UNKNOWN : this.read(own, f.name), null);
        return;
      }
      case 'record': {
        const r = t.bare(ty);
        let i = 0;
        for (const f of p.fields) {
          const of = r.k !== 'record' ? UNKNOWN : f.name === null ? r.pos[i++] : r.named.find(([n]) => n === f.name)?.[1];
          this.match(f.p, of ?? UNKNOWN, null);
        }
        return;
      }
      case 'list': {
        const e = p.type ? t.type(p.type, this.env) : t.asCore(ty, 'Iterable')?.[0] ?? UNKNOWN;
        for (const x of p.items) if (x.p) this.match(x.p, x.rest ? t.core('List', e) : e, null);
        return;
      }
      case 'map': {
        const of = p.targs?.[1] ? t.type(p.targs[1], this.env) : t.asCore(ty, 'Map')?.[1] ?? UNKNOWN;
        for (const [k, v] of p.entries) { this.expr(k, null); this.match(v, of, null); }
        return;
      }
      case 'and': this.match(p.l, ty, on); this.match(p.r, (on && this.fact(on)) ?? ty, on); return;
      case 'or': this.match(p.l, ty, null); this.match(p.r, ty, null); return;
      case 'cast': this.match(p.p, t.type(p.type, this.env), on); return;
      case 'value': this.expr(p.e, ty);
    }
  }

  /** `cls` with the arguments it has to have to be a `ty`. */
  private narrowed(cls: Cls, ty: Ty): Ty {
    const self = this.t.self(cls);
    const sol = new Map<TypeParam, Ty>();
    const b = this.t.bare(ty);
    if (b.k === 'cls') {
      const up = this.t.as(self, b.cls);
      if (up) up.forEach((u, i) => this.t.unify(u, b.args[i]!, new Set(cls.d.tparams), sol));
    }
    return this.t.instance(cls, cls.d.tparams.map((p) => sol.get(p) ?? UNKNOWN));
  }

  private fact(e: Expr): Ty | undefined { const at = this.place(e); return at === null ? undefined : this.facts.get(at); }

  // ── expressions ──

  private call(at: number, c: CallTarget): void { this.calls.set(at, this.told(c)); }

  private told(c: CallTarget): CallTarget {
    const from = [...this.t.reads].filter((path) => path !== this.file.path);
    return from.length > 0 ? { ...c, from } : c;
  }

  private settle(l: Local, ty: Ty): void { l.ty = ty; this.reading(l.from, this.t.reads); }

  private exprs(list: readonly Expr[]): void { for (const e of list) this.expr(e, null); }

  /** The type of `e`, where a `want` is asked for. What it is read from is its own, and then the expression's that it is in. */
  expr(e: Expr, want: Ty | null): Ty {
    // A closure's parameters are what the call around it makes them.
    if (e.k === 'fn' || e.k === 'id' || e.k === 'this' || e.k === 'target' || e.k === 'short') return this.typed(e, want);
    const outer = this.t.reads;
    // What a closure in it is handed comes from what is asked for.
    const own = (this.t.reads = new Set(want && asksFunction(want) ? outer : undefined));
    const ty = this.typed(e, want);
    this.reading(outer, own);
    this.t.reads = outer;
    return ty;
  }

  private typed(e: Expr, want: Ty | null): Ty {
    const t = this.t;
    switch (e.k) {
      case 'bad': return UNKNOWN;
      case 'target': this.reading(t.reads, this.cascaded.from); return this.cascaded.ty;
      case 'lit': this.exprs(e.parts); return e.type === 'Null' ? NEVER : e.type === 'int' && want && t.isCore(want, 'double') ? want : t.core(e.type);
      case 'this': return this.facts.get('this') ?? this.self;
      case 'super': return this.self;
      case 'id': case 'get': case 'inst': case 'short': return this.fact(e) ?? this.valueOf(this.look(e, want));
      case 'call': return this.called(e, want);
      case 'new': return this.created(e, want);
      case 'index': {
        const on = this.expr(e.on, null);
        const key = t.asCore(on, 'Map')?.[0] ?? null;
        this.expr(e.e, key);
        return this.operator(on, '[]');
      }
      case 'unary': {
        if (e.op === '!') { this.test(e.e); return t.core('bool'); }
        const ty = this.expr(e.e, e.op === '-' ? want : null);
        if (e.op === '-' || e.op === '~') return t.isCore(ty, 'int') || t.isCore(ty, 'double') ? ty : this.operator(ty, e.op, true);
        return ty;
      }
      case 'binary': return this.binary(e, want);
      case 'is': this.test(e); return t.core('bool');
      case 'as': {
        const ty = t.type(e.type, this.env);
        this.expr(e.e, null);
        this.shown(e.e, ty);
        return ty;
      }
      case 'cond': {
        const r = this.test(e.c);
        let a: Ty = UNKNOWN;
        let b: Ty = UNKNOWN;
        this.branch(r.yes, r.no, () => { a = this.expr(e.a, want); }, () => { b = this.expr(e.b, want); });
        return this.joined(a, b, want);
      }
      case 'assign': return this.assigned(e);
      case 'await': return this.awaited(this.expr(e.e, want && t.core('FutureOr', want)));
      case 'throw': this.expr(e.e, null); return NEVER;
      case 'cascade': {
        const on = this.expr(e.on, want);
        const outer = this.cascaded;
        const inner = { ty: on, from: new Set(t.reads) };
        for (const s of e.sections) { this.cascaded = inner; this.expr(s, null); }
        this.cascaded = outer;
        return on;
      }
      case 'list': {
        const of = e.targs?.[0] ? t.type(e.targs[0], this.env) : want ? t.asCore(want, 'Iterable')?.[0] ?? null : null;
        const known = of && settled(of) ? of : null;
        const got: Ty[] = [];
        this.scoped(() => { for (const i of e.items) this.item(i, known, null, got, []); });
        return t.core('List', known ?? this.all(got));
      }
      case 'braces': return this.braces(e, want);
      case 'record': {
        const w = want && t.bare(want);
        const pos: Ty[] = [];
        const named: Array<[string, Ty]> = [];
        for (const a of e.args) {
          if (a.name === null) pos.push(this.expr(a.e, w?.k === 'record' ? w.pos[pos.length] ?? null : null));
          else named.push([a.name, this.expr(a.e, w?.k === 'record' ? w.named.find(([n]) => n === a.name)?.[1] ?? null : null)]);
        }
        return { k: 'record', pos, named };
      }
      case 'fn': return this.closure(e.fn, want, null);
      case 'switch': {
        const ty = this.expr(e.e, null);
        const before = this.facts;
        const got: Ty[] = [];
        for (const c of e.cases) {
          this.facts = before;
          this.scoped(() => { this.case(c, ty, e.e); got.push(this.expr(c.e!, want)); });
        }
        this.facts = before;
        return got.reduce((a, b) => this.joined(a, b, want), NEVER);
      }
    }
  }

  private joined(a: Ty, b: Ty, want: Ty | null): Ty {
    const r = this.t.join(a, b);
    return want && settled(want) && (r.k === '?' || this.t.isCore(r, 'Object')) ? want : r;
  }

  private all(list: readonly Ty[]): Ty { return list.length === 0 ? DYNAMIC : list.reduce((a, b) => this.t.join(a, b)); }

  private item(i: Item, of: Ty | null, val: Ty | null, got: Ty[], vals: Ty[]): void {
    const t = this.t;
    switch (i.k) {
      case 'item': got.push(this.expr(i.e, of)); return;
      case 'entry': got.push(this.expr(i.key, of)); vals.push(this.expr(i.value, val)); return;
      case 'spread': {
        const ty = this.expr(i.e, val ? (of && t.core('Map', of, val)) : of && t.core('Iterable', of));
        const m = t.asCore(ty, 'Map');
        if (m) { got.push(m[0]!); vals.push(m[1]!); } else got.push(t.asCore(ty, 'Iterable')?.[0] ?? UNKNOWN);
        return;
      }
      case 'if': this.scoped(() => {
        const r = this.cond(i.c);
        const other = i.else;
        this.branch(r.yes, r.no, () => this.item(i.then, of, val, got, vals), other && (() => this.item(other, of, val, got, vals)));
      }); return;
      case 'for': this.scoped(() => {
        const before = this.facts;
        this.head(i.head);
        this.item(i.body, of, val, got, vals);
        if (i.head.k === 'loop') this.exprs(i.head.step);
        this.facts = before;
      });
    }
  }

  private braces(e: Expr & { k: 'braces' }, want: Ty | null): Ty {
    const t = this.t;
    const targs = e.targs?.map((a) => t.type(a, this.env)) ?? null;
    const w = want && settledOr(want) ? want : null;
    const map = targs ? (targs.length === 2 ? targs : null) : w && t.asCore(w, 'Map');
    const set = targs ? (targs.length === 1 ? targs : null) : w && !map ? t.asCore(w, 'Iterable') : null;
    const key = (map ?? set)?.[0] ?? null;
    const val = map?.[1] ?? null;
    const got: Ty[] = [];
    const vals: Ty[] = [];
    const k = key && settled(key) ? key : null;
    const v = val && settled(val) ? val : null;
    this.scoped(() => { for (const i of e.items) this.item(i, k, map ? v ?? UNKNOWN : null, got, vals); });
    return map || (!set && (vals.length > 0 || e.items.length === 0)) ? t.core('Map', k ?? this.all(got), v ?? this.all(vals)) : t.core('Set', k ?? this.all(got));
  }

  private awaited(ty: Ty): Ty {
    const b = this.t.bare(ty);
    if (b.k !== 'cls') return ty;
    return (this.t.asCore(b, 'Future') ?? this.t.asCore(b, 'FutureOr'))?.[0] ?? ty;
  }

  private operator(on: Ty, op: string, unary = false): Ty {
    if (on.k === 'dynamic') return DYNAMIC;
    const found = this.t.member(on, op);
    if (found && typeof found !== 'string') {
      let f = found;
      const list = f.e.cls?.inst.get(op);
      const other = unary && list && list.length > 1 ? list.find((x) => x.k === 'fn' && x.n.params.length === 0) : undefined;
      if (other) f = { e: other, args: f.args };
      const v = this.t.valueOf(f);
      return v.k === 'fn' ? v.ret : UNKNOWN;
    }
    const ext = this.t.extension(this.file, on, op);
    const v = ext && ext !== '?' ? this.t.valueOf(ext.found) : null;
    return v?.k === 'fn' ? v.ret : UNKNOWN;
  }

  private binary(e: Expr & { k: 'binary' }, want: Ty | null): Ty {
    const t = this.t;
    if (e.op === '&&' || e.op === '||') { const r = this.test(e); this.facts = this.both(r.yes, r.no); return t.core('bool'); }
    if (e.op === '??') {
      const l = this.expr(e.l, want);
      const before = this.facts;
      const r = this.expr(e.r, want ?? (l.k === '?' || l.k === 'never' ? null : l));
      if (r.k !== 'never') this.facts = this.both(before, this.facts);
      return this.joined(l, r, want);
    }
    const l = this.expr(e.l, null);
    if (COMPARES.has(e.op)) { this.expr(e.r, e.op === '==' || e.op === '!=' ? l : null); return t.core('bool'); }
    const found = t.member(l, e.op);
    const sig = found && typeof found !== 'string' ? t.valueOf(found) : null;
    const r = this.expr(e.r, sig?.k === 'fn' ? sig.params[0]?.ty ?? null : null);
    // `int + double` is a double, and `int + int` an int.
    if (t.isCore(l, 'int') && e.op !== '/' && e.op !== '~/') { if (t.isCore(r, 'int')) return l; if (t.isCore(r, 'double')) return r; }
    if (t.isCore(l, 'double') && e.op !== '~/') return l;
    return this.operator(l, e.op);
  }

  private assigned(e: Expr & { k: 'assign' }): Ty {
    const t = this.t;
    const l = e.l;
    let want: Ty;
    if (l.k === 'id') {
      const local = this.local(l.name);
      want = local ? local.ty : this.target(l);
      const ty = this.expr(e.r, want.k === '?' ? null : want);
      if (e.op === '=' || e.op === '??=') {
        if (local && local.ty.k === '?' && ty.k !== '?' && ty.k !== 'never') this.settle(local, ty);
        else if (e.op === '=') this.forget(l);
      }
      return e.op === '=' ? ty : e.op === '??=' ? t.join(want, ty) : want;
    }
    if (l.k === 'get') {
      want = this.target(l);
      const ty = this.expr(e.r, want.k === '?' ? null : want);
      if (e.op === '=') this.forget(l);
      return e.op === '=' ? ty : want.k === '?' ? ty : want;
    }
    if (l.k === 'index') {
      const on = this.expr(l.on, null);
      const m = t.asCore(on, 'Map');
      this.expr(l.e, m?.[0] ?? null);
      want = this.operator(on, '[]');
      const ty = this.expr(e.r, want.k === '?' ? null : want);
      return e.op === '=' || want.k === '?' ? ty : want;
    }
    this.expr(l, null);
    return this.expr(e.r, null);
  }

  /** The type that is assigned to by a name or `x.name`. */
  private target(l: Expr & { k: 'id' | 'get' }): Ty {
    const of = (f: Found | 'out' | '?' | null): Ty => {
      if (!f || typeof f === 'string') return UNKNOWN;
      const v = this.t.valueOf(f);
      return f.e.k === 'fn' ? (f.e.n.what === 'setter' && v.k === 'fn' ? v.params[0]?.ty ?? UNKNOWN : v) : v;
    };
    if (l.k === 'id') {
      if (this.cls && !this.isStatic) { const m = this.t.member(this.self, l.name, true); if (m && typeof m !== 'string') return of(m); }
      const r = this.look(l, null);
      return r.k === 'value' ? r.ty : UNKNOWN;
    }
    const on = l.on.k === 'super' ? null : this.look(l.on, null);
    if (!on) return of(this.t.member(this.self, l.name, true, true));
    if (on.k === 'type' || on.k === 'prefix') { const r = this.step(on, l.name, null); return r.k === 'value' ? r.ty : UNKNOWN; }
    const ty = this.fact(l.on) ?? this.valueOf(on);
    const m = this.t.member(ty, l.name, true);
    if (m && typeof m !== 'string') return of(m);
    const x = this.t.extension(this.file, ty, l.name, true);
    return of(x && x !== '?' ? x.found : null);
  }

  // ── names ──

  /** What `e` stands for: a value, unless it names a type, a function or an import's prefix. */
  private look(e: Expr, want: Ty | null): Ref {
    switch (e.k) {
      case 'id': {
        const shown = this.fact(e);
        if (shown) return { k: 'value', ty: shown };
        return this.named(e.name);
      }
      case 'get': {
        if (e.on.k === 'super') return this.found(this.t.member(this.self, e.name, false, true), this.self, e.name, true);
        const on = this.look(e.on, null);
        const shown = this.fact(e);
        if (shown) return { k: 'value', ty: shown };
        return this.step(on, e.name, want);
      }
      case 'short': {
        const w = want && (this.t.asCore(want, 'FutureOr')?.[0] ?? want);
        if (!w) return { k: '?', how: 'path' };
        const b = this.t.bare(w);
        return b.k === 'cls' ? this.step({ k: 'type', ty: b, cls: b.cls }, e.name, want) : b.k === 'out' ? { k: 'out', how: 'path' } : { k: '?', how: 'path' };
      }
      case 'inst': {
        const on = this.look(e.on, null);
        const targs = e.targs.map((a) => this.t.type(a, this.env));
        if (on.k === 'type') {
          if (!on.cls) return on;
          // An alias of a type with arguments has its own.
          return { k: 'type', cls: on.cls, ty: this.applied(e.on, targs) ?? this.t.instance(on.cls, targs) };
        }
        if (on.k === 'made') return { ...on, args: targs };
        if (on.k === 'fn' || on.k === 'local') {
          const v = this.valueOf(on);
          return { k: 'value', ty: v.k === 'fn' ? { ...(this.t.subst({ ...v, tparams: [] }, new Map(v.tparams.map((p, i) => [p, targs[i] ?? UNKNOWN]))) as FnTy) } : v };
        }
        return on;
      }
      default: return { k: 'value', ty: this.expr(e, want) };
    }
  }

  /** A named type with arguments, which reads through an alias. */
  private applied(e: Expr, targs: readonly Ty[]): Ty | null {
    const prefix = e.k === 'get' && e.on.k === 'id' ? e.on.name : '';
    const name = e.k === 'id' ? e.name : e.k === 'get' ? e.name : '';
    const found = this.t.project.lookup(this.file, prefix, name);
    const alias = Array.isArray(found) ? found.find((x) => x.k === 'alias') : undefined;
    if (!alias || alias.k !== 'alias') return null;
    const env = this.t.within(this.t.envOfFile(alias.file), alias.d.tparams);
    return this.t.subst(this.t.type(alias.d.type, env), new Map(alias.d.tparams.map((p, i) => [p, targs[i] ?? UNKNOWN])));
  }

  private named(name: string): Ref {
    const t = this.t;
    const l = this.local(name);
    if (l) return l.fn ? { k: 'local', local: l } : { k: 'value', ty: l.ty };
    const v = this.env.vars.get(name);
    if (v) return { k: 'type', ty: t.tv(v), cls: null };
    // The names of the class come before the file's, and those it inherits after them.
    if (this.cls) {
      const own = this.cls.inst.has(name) && !this.isStatic ? this.found(t.member(this.cls.d.k === 'extension' ? { k: 'cls', cls: this.cls, args: this.cls.d.tparams.map((p) => t.tv(p)) } : this.self, name), this.self, name, true) : null;
      if (own) return own;
      const r = this.ofClass(this.cls, null, name, true);
      if (r) return r;
    }
    if (t.project.isPrefix(this.file, name)) return { k: 'prefix', name };
    const found = t.project.lookup(this.file, '', name);
    if (Array.isArray(found)) return this.entity(found, 'name');
    if (this.cls && !this.isStatic) {
      const m = t.member(this.self, name);
      if (m && m !== '?' && m !== 'out') return this.found(m, this.self, name, true);
      const ext = t.extension(this.file, this.self, name);
      if (ext === '?') return { k: '?', how: 'method' };
      if (ext) return { ...this.found(ext.found, this.self, name, true), sure: ext.sure } as Ref;
      if (m === 'out') return found === OUTSIDE && /^_?[A-Z]/.test(name) ? { k: 'out', how: 'name', name } : { k: 'out', how: 'method', on: this.self };
      if (m === '?') return { k: '?', how: 'name' };
    }
    return found === OUTSIDE ? { k: 'out', how: 'name', name } : { k: '?', how: 'name' };
  }

  private entity(found: readonly Entity[], how: CallTarget['how']): Ref {
    const t = this.t;
    for (const e of found) {
      if (e.k === 'type') return { k: 'type', ty: t.instance(e.cls, e.cls.d.tparams.map(() => UNKNOWN)), cls: e.cls };
      if (e.k === 'alias') {
        const ty = t.bare(t.type(e.d.type, t.within(t.envOfFile(e.file), e.d.tparams)));
        const free = t.subst(ty, new Map(e.d.tparams.map((p) => [p, UNKNOWN])));
        return { k: 'type', ty: free, cls: free.k === 'cls' ? free.cls : null };
      }
      if (e.k === 'var') return { k: 'value', ty: t.varType(e), by: e };
      if (e.n.what === 'getter') return { k: 'value', ty: t.sig(e).ret, by: e };
      if (e.n.what !== 'setter') return { k: 'fn', fn: e, args: [], how, sure: true };
    }
    return { k: '?', how };
  }

  /** A static member, constructor or enum constant `name` of a class. */
  private ofClass(cls: Cls, args: readonly Ty[] | null, name: string, inside = false): Ref | null {
    const t = this.t;
    const e = name === 'new' && !inside ? undefined : t.static(cls, name);
    if (name === 'new' && !inside) { const c = t.static(cls, ''); return { k: 'made', cls, args, fn: c?.k === 'fn' ? c : null }; }
    if (e) {
      if (e.k === 'var') return { k: 'value', ty: t.varType(e), by: e };
      if (e.n.what === 'constructor' || e.n.what === 'factory') return inside ? null : { k: 'made', cls, args, fn: e };
      if (e.n.what === 'getter') return { k: 'value', ty: t.sig(e).ret, by: e };
      return { k: 'fn', fn: e, args: [], how: inside ? 'name' : 'path', sure: true };
    }
    if (cls.d.k === 'enum') {
      if (cls.d.constants.some((c) => c.name === name)) return { k: 'value', ty: t.instance(cls, []) };
      if (name === 'values') return { k: 'value', ty: t.core('List', t.instance(cls, [])) };
    }
    return null;
  }

  /** `on.name` */
  private step(on: Ref, name: string, _want: Ty | null): Ref {
    const t = this.t;
    switch (on.k) {
      case 'prefix': {
        const found = t.project.lookup(this.file, on.name, name);
        return Array.isArray(found) ? this.entity(found, 'path') : found === OUTSIDE ? { k: 'out', how: 'path', name } : { k: '?', how: 'path' };
      }
      case 'type': {
        if (on.cls) {
          const args = on.ty.k === 'cls' && on.ty.args.some((a) => a.k !== '?') ? on.ty.args : null;
          const r = this.ofClass(on.cls, args, name);
          if (r) return r;
          if (on.cls.file.outside) return { k: 'out', how: 'path' };
          // `A.toString()`, of the type itself, or a static member that a missing part or macro declares.
          return { k: '?', how: 'path' };
        }
        return { k: on.ty.k === 'out' ? 'out' : '?', how: 'path' };
      }
      case 'out': return on.how === 'method' ? this.step({ k: 'value', ty: this.valueOf(on) }, name, null)
        // `Paint.from(x)` is most likely a Paint, and `Theme.of(x)` is not.
        : { k: 'out', how: 'path', name: /^(?:maybeOf|of|instance)$/.test(name) ? undefined : on.name };
      case '?': return { k: '?', how: on.how === 'method' ? 'method' : 'path' };
      default: {
        const ty = this.valueOf(on);
        if (ty.k === 'record') {
          const i = /^\$([1-9]\d*)$/.exec(name);
          const of = i ? ty.pos[Number(i[1]) - 1] : ty.named.find(([n]) => n === name)?.[1];
          if (of) return { k: 'value', ty: of };
        }
        if (ty.k === 'fn' && name === 'call') return { k: 'value', ty };
        if (ty.k === 'dynamic') return { k: 'value', ty: DYNAMIC, loose: true };
        const m = t.member(ty, name);
        if (m && typeof m !== 'string') return this.found(m, ty, name, false);
        const ext = t.extension(this.file, ty, name);
        if (ext === '?') return { k: '?', how: 'method' };
        if (ext) { const r = this.found(ext.found, ty, name, false); return r.k === 'fn' ? { ...r, sure: ext.sure } : r; }
        // Known to have none: a class whose generated part is missing, or a hole in what is read here.
        return m === 'out' ? { k: 'out', how: 'method', on: ty } : { k: '?', how: 'method' };
      }
    }
  }

  private found(m: Found | 'out' | '?' | null, on: Ty, _name: string, bare: boolean): Ref {
    if (m === 'out') return { k: 'out', how: 'method', on };
    if (!m || m === '?') return { k: '?', how: 'method' };
    // A private member of another library is another name.
    if (m.e.n.name.startsWith('_') && !this.t.project.inLibraryOf(this.file, m.e.file)) return { k: 'out', how: 'method' };
    if (m.e.k === 'fn' && m.e.n.what !== 'getter' && m.e.n.what !== 'setter') return { k: 'fn', fn: m.e, args: m.args, how: bare ? 'name' : 'method', sure: true };
    return { k: 'value', ty: this.t.valueOf(m), by: m.e };
  }

  private read(ty: Ty, name: string): Ty { return this.valueOf(this.step({ k: 'value', ty }, name, null)); }

  private valueOf(r: Ref): Ty {
    switch (r.k) {
      case 'value': return r.ty;
      case 'fn': return this.t.valueOf({ e: r.fn, args: r.args });
      case 'local': return r.local.ty;
      case 'type': return this.t.core('Type');
      case 'made': {
        const sig = r.fn ? this.t.sig(r.fn) : null;
        const self = this.t.self(r.cls);
        const f: FnTy = sig ?? { k: 'fn', tparams: r.cls.d.tparams, params: [], ret: self };
        return r.args ? this.t.subst({ ...f, tparams: [] }, this.t.argsOf(r.cls, r.args)) : f;
      }
      // `widget` of an outside State<Mine> is a Mine.
      case 'out': return r.on && this.t.holds(r.on) ? UNKNOWN : OUT;
      default: return UNKNOWN;
    }
  }

  // ── calls ──

  private called(e: Expr & { k: 'call' }, want: Ty | null): Ty {
    const t = this.t;
    const on = this.look(e.on, want);
    const name = e.on.k === 'id' || e.on.k === 'get' || e.on.k === 'short' ? e.on.name : 'call';
    const targs = e.targs?.map((a) => t.type(a, this.env)) ?? null;
    switch (on.k) {
      case 'fn': {
        this.call(e.at, { name, to: on.fn.file.outside ? 'none' : on.fn, sure: on.sure, how: on.how });
        return this.apply(this.valueOf(on), e.args, targs, want, on.fn);
      }
      case 'type': {
        if (!on.cls) {
          this.call(e.at, { name, to: on.ty.k === 'out' ? 'none' : undefined, sure: true, how: 'path' });
          this.args(e.args, null, null);
          return on.ty;
        }
        if (on.cls.d.k === 'extension') {
          // `Ext(x).f()`: the members of Ext, on x.
          const x = e.args[0] ? this.expr(e.args[0].e, null) : UNKNOWN;
          this.call(e.at, { name, to: 'none', sure: true, how: 'path' });
          const sol = new Map<TypeParam, Ty>();
          t.unify(t.self(on.cls), x, new Set(on.cls.d.tparams), sol);
          return { k: 'cls', cls: on.cls, args: on.cls.d.tparams.map((p) => sol.get(p) ?? UNKNOWN) };
        }
        const given = targs ? (t.bare(this.look({ k: 'inst', on: e.on, targs: e.targs! }, null).k === 'type' ? (this.look({ k: 'inst', on: e.on, targs: e.targs! }, null) as Ref & { k: 'type' }).ty : UNKNOWN)) : on.ty;
        const args = given.k === 'cls' && given.args.some((a) => a.k !== '?') ? given.args : null;
        return this.construct(e, on.cls, args, t.static(on.cls, ''), want, on.cls.d.name);
      }
      case 'made': return this.construct(e, on.cls, targs ?? on.args, on.fn ?? undefined, want, name);
      case 'local': {
        this.call(e.at, { name, to: undefined, sure: true, how: 'name' });
        return this.apply(on.local.ty, e.args, targs, want, null);
      }
      case 'value': {
        const ty = t.bare(on.ty);
        const by = on.by && !on.by.file.outside && (on.by.k === 'fn' || on.by.n.kept) ? on.by : null;
        if (ty.k === 'cls') {
          const c = t.member(ty, 'call');
          const x = c && typeof c !== 'string' ? null : t.extension(this.file, ty, 'call');
          const m = c && typeof c !== 'string' ? c : x && x !== '?' ? x.found : null;
          if (m) {
            const fn = m.e.k === 'fn' && m.e.n.what === 'function' ? m.e : null;
            this.call(e.at, { name, to: by ?? (fn && !fn.file.outside ? fn : 'none'), sure: true, how: 'method' });
            return this.apply(t.valueOf(m), e.args, targs, want, fn);
          }
        }
        // A value that is called is a function kept in a variable, whoever it was.
        const held = ty.k === 'fn' || ty.k === 'dynamic' || ty.k === 'out' || ty.k === 'cls';
        this.call(e.at, { name, to: by ?? (held && !on.loose ? 'none' : undefined), sure: true, how: 'method' });
        return this.apply(ty, e.args, targs, want, null);
      }
      case 'out':
        this.call(e.at, { name, to: 'none', sure: true, how: on.how });
        if (!on.name || !/^[A-Z]/.test(on.name)) return this.outside(e.args, targs, on.on);
        const got = this.args(e.args, null, null);
        return { k: 'out', name: on.name, holds: (targs ?? got).some(inside) };
      default:
        this.call(e.at, { name, to: undefined, sure: false, how: on.k === '?' ? on.how : 'path', cascade: cascades(e) });
        return this.outside(e.args, targs, UNKNOWN);
    }
  }

  /**
   * What a function outside the project returns, or one that isn't known:
   * something of outside too, unless a class of the project is named to it
   * (`locate<Service>()`) or goes into it, by an argument or by the value it
   * is called `on`.
   */
  private outside(args: readonly Arg[], targs: readonly Ty[] | null, on?: Ty): Ty {
    const got = this.args(args, null, null);
    if (targs?.length === 1 && targs[0]!.k === 'cls' && !targs[0]!.cls.file.outside) return targs[0]!;
    return (on && inside(on)) || got.some(inside) || targs?.some(inside) ? UNKNOWN : OUT;
  }

  private created(e: Expr & { k: 'new' }, want: Ty | null): Ty {
    const t = this.t;
    const { type } = e;
    // `new A.named(…)` reads as a class `named` under a prefix `A`.
    if (type.prefix !== null && !t.project.isPrefix(this.file, type.prefix)) {
      const on: Ref = this.look({ k: 'id', name: type.prefix }, null);
      if (on.k === 'type' && on.cls) {
        const made = t.static(on.cls, type.name);
        const r = this.construct(e, on.cls, type.args.length > 0 ? type.args.map((a) => t.type(a, this.env)) : null, made, want, type.name);
        if (!made && !on.cls.file.outside) this.both2(e, { name: type.name, to: undefined, sure: false, how: 'path' });
        return r;
      }
      if (on.k === 'out') {
        this.both2(e, { name: type.name, to: 'none', sure: true, how: 'path' });
        this.args(e.args, null, null);
        return { k: 'out', name: type.prefix };
      }
    }
    const ty = t.type(type, this.env);
    if (ty.k !== 'cls') {
      this.both2(e, { name: type.name, to: ty.k === 'out' ? 'none' : undefined, sure: true, how: 'path' });
      this.args(e.args, null, null);
      return ty;
    }
    return this.construct(e, ty.cls, type.args.length > 0 || ty.cls.d.name !== type.name ? ty.args : null, t.static(ty.cls, ''), want, type.name);
  }

  private both2(e: { at: number; from: number }, c: CallTarget): void { const told = this.told(c); this.calls.set(e.at, told); this.made.set(e.from, told); }

  /** A call of a constructor; `args` are the class's type arguments where they are written. */
  private construct(e: { at: number; from: number; args: Arg[] }, cls: Cls, args: readonly Ty[] | null, made: Fn | Var | undefined, want: Ty | null, name: string): Ty {
    const t = this.t;
    const fn = made?.k === 'fn' ? made : null;
    this.both2(e, { name, to: cls.file.outside ? 'none' : fn && fn.n.name !== '' ? fn : cls, sure: true, how: 'path' });
    const self = t.self(cls);
    const sig: FnTy = fn ? t.sig(fn) : { k: 'fn', tparams: cls.d.tparams, params: [], ret: self };
    const known = fn || !cls.file.outside;
    if (args) {
      const map = t.argsOf(cls, args);
      this.args(e.args, known ? sig.params.map((p) => ({ ...p, ty: t.subst(p.ty, map) })) : null, null);
      return { k: 'cls', cls, args };
    }
    return this.apply({ ...sig, tparams: cls.d.tparams }, e.args, null, want, null, !known);
  }

  /** The type of calling a value of type `f`. */
  private apply(f: Ty, args: readonly Arg[], targs: readonly Ty[] | null, want: Ty | null, fn: Fn | null, loose = false): Ty {
    const t = this.t;
    if (f.k !== 'fn') {
      const r = this.outside(args, targs, f.k === 'out' ? undefined : UNKNOWN);
      return f.k === 'dynamic' ? DYNAMIC : r;
    }
    if (f.tparams.length === 0) { this.args(args, loose ? null : f.params, null); return f.ret; }
    if (targs) {
      const map: Subst = new Map(f.tparams.map((p, i) => [p, targs[i] ?? UNKNOWN]));
      const g = t.subst({ ...f, tparams: [] }, map) as FnTy;
      this.args(args, g.params, null);
      return g.ret;
    }
    const vars = new Set(f.tparams);
    const sol = new Map<TypeParam, Ty>();
    // What is asked for says what the arguments don't.
    const hint = new Map<TypeParam, Ty>();
    if (want && want.k !== 'dynamic' && want.k !== 'void' && want.k !== '?') this.hint(f.ret, want, vars, hint);
    this.args(args, f.params, { vars, sol, hint });
    const map = new Map<TypeParam, Ty>();
    for (const p of f.tparams) {
      let s = sol.get(p);
      const h = hint.get(p);
      if (h && settled(h) && (!s || s.k === '?' || s.k === 'never' || t.isA(s, h))) s = h;
      if (!s || s.k === 'never') s = t.boundary(p) ?? (s ? DYNAMIC : fn?.file.outside || loose ? UNKNOWN : DYNAMIC);
      map.set(p, s);
    }
    return t.subst(f.ret, map);
  }

  /** What the variables in `ret` are where a `want` is asked for. */
  private hint(ret: Ty, want: Ty, vars: ReadonlySet<TypeParam>, out: Map<TypeParam, Ty>): void {
    const t = this.t;
    if (ret.k === 'tv') { if (vars.has(ret.p)) out.set(ret.p, want); return; }
    if (ret.k === 'cls') {
      let w = want;
      if (w.k === 'cls' && t.isCore(w, 'FutureOr')) w = t.isCore(ret, 'Future') ? t.core('Future', w.args[0]!) : w.args[0]!;
      if (w.k !== 'cls') return;
      const up = t.as(ret, w.cls);
      up?.forEach((u, i) => t.unify(u, w.k === 'cls' ? w.args[i]! : UNKNOWN, vars, out));
      return;
    }
    if (ret.k === 'fn' && want.k === 'fn') t.unify(ret, want, vars, out);
  }

  /** Reads the arguments of a call: those without a closure first, so that a closure's parameters can go by them. */
  private args(args: readonly Arg[], params: readonly ParamTy[] | null, generic: { vars: ReadonlySet<TypeParam>; sol: Map<TypeParam, Ty>; hint: Map<TypeParam, Ty> } | null): Ty[] {
    const pos = params?.filter((p) => !p.named);
    let i = 0;
    const jobs = args.map((a) => ({ a, p: a.name === null ? pos?.[i++] : params?.find((p) => p.named && p.name === a.name) }));
    const given = (ty: Ty): Ty => {
      if (!generic) return ty;
      const map = new Map<TypeParam, Ty>();
      for (const v of generic.vars) map.set(v, pickTy(generic.sol.get(v), generic.hint.get(v)));
      return this.t.subst(ty, map);
    };
    const all: Ty[] = [];
    const one = ({ a, p }: (typeof jobs)[number]): void => {
      const got = this.expr(a.e, p ? given(p.ty) : null);
      if (p && generic) this.t.unify(p.ty, got, generic.vars, generic.sol);
      all.push(got);
    };
    if (!generic) { jobs.forEach(one); return all; }
    for (const j of jobs) if (j.a.e.k !== 'fn') one(j);
    for (const j of jobs) if (j.a.e.k === 'fn') one(j);
    return all;
  }

  private closure(c: Closure, want: Ty | null, local: Local | null): Ty {
    const t = this.t;
    const env = this.env;
    this.env = t.within(env, c.tparams);
    const w = want && t.bare(want);
    const asked = w?.k === 'fn' ? w : null;
    const pos = asked?.params.filter((p) => !p.named);
    let i = 0;
    const params = c.params.map((p): ParamTy => {
      const from = p.named ? asked?.params.find((q) => q.named && q.name === p.name) : pos?.[i++];
      const ty = p.type ? t.type(p.type, this.env) : from?.ty ?? (local || (w && w.k === 'dynamic') ? DYNAMIC : UNKNOWN);
      return { name: p.name, named: p.named, ty };
    });
    const { returns, facts, dead } = this;
    const declared = c.ret ? t.type(c.ret, this.env) : null;
    if (local && declared) local.ty = { k: 'fn', tparams: c.tparams, params, ret: declared };
    const ret = declared ?? asked?.ret ?? null;
    const given: Returns = (this.returns = { tys: [], want: ret && this.returned(ret, c.body.flavor), from: new Set() });
    this.scopes.push(new Map());
    for (const p of params) this.declare(p.name, p.ty);
    this.code(c.body);
    this.scopes.pop();
    const { tys } = given;
    this.returns = returns;
    this.reading(t.reads, given.from);
    this.facts = facts;
    this.dead = dead;
    this.env = env;
    let got: Ty = tys.length === 0 ? VOID : tys.reduce((a, b) => t.join(a, b));
    if (c.body.flavor === 'async') got = t.core('Future', this.awaited(got));
    else if (c.body.flavor !== '') got = t.core(c.body.flavor === 'sync*' ? 'Iterable' : 'Stream', tys.length === 0 ? DYNAMIC : got);
    return { k: 'fn', tparams: c.tparams, params, ret: declared ?? got };
  }
}

/** Whether a function is asked for, or something with one in it. */
function asksFunction(t: Ty): boolean { return t.k === 'fn' || (t.k === 'cls' && t.args.some(asksFunction)) || (t.k === 'record' && (t.pos.some(asksFunction) || t.named.some(([, x]) => asksFunction(x)))); }

/** Whether a call is on the value of a cascade, or further along from it. */
function cascades(e: Expr): boolean {
  while (e.k === 'get' || e.k === 'call' || e.k === 'index') e = e.on;
  return e.k === 'target';
}

function pickTy(a: Ty | undefined, b: Ty | undefined): Ty { return a && a.k !== '?' && a.k !== 'never' ? a : b ?? a ?? UNKNOWN; }

/** Whether a type is known throughout. */
function settled(t: Ty): boolean {
  switch (t.k) {
    case '?': return false;
    case 'cls': return t.args.every(settled);
    case 'fn': return settled(t.ret) && t.params.every((p) => settled(p.ty));
    case 'record': return t.pos.every(settled) && t.named.every(([, x]) => settled(x));
    default: return true;
  }
}
function settledOr(t: Ty): boolean { return t.k !== '?' && t.k !== 'dynamic'; }

export type { Env, TypeSyn };
