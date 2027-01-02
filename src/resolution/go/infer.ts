/**
 * Follows the values through one function's body, in the order Go reads it,
 * and notes what each call in it goes to.
 */
import type { Func, GoFile, Import, Package, Value } from './project';
import { parseGoValues, type Expr, type Param, type Signature, type Stmt } from './syntax';
import { GoTypes, NO_FILES, OUTSIDE, listOf, mayHoldOurs, pointerTo, type Env, type FuncType, type T } from './types';

export interface CallTarget {
  name: string;
  /**
   * The function, or the package's `var` that holds it; null for a call that
   * is to none of the project's, or through another value; undefined when it
   * can't be told.
   */
  fn: Func | Value | null | undefined;
  /** By a bare name, a package's name, or a receiver. */
  how: 'name' | 'package' | 'method';
  /** The files that what a method is called on was read from. */
  from: ReadonlySet<string>;
}

interface Binding { t: T; /** It names a type. */ type?: boolean; from: ReadonlySet<string> | null }
class Scope {
  readonly names = new Map<string, Binding>();
  constructor(readonly up: Scope | null) {}
  get(name: string): Binding | undefined {
    for (let s: Scope | null = this; s; s = s.up) {
      const b = s.names.get(name);
      if (b) return b;
    }
    return undefined;
  }
}

/** What a call's function part is. */
interface Callee { fn: CallTarget['fn']; how: CallTarget['how']; name: string; t: T }

const BUILTINS: ReadonlySet<string> = new Set([
  'append', 'cap', 'clear', 'close', 'complex', 'copy', 'delete', 'imag', 'len', 'make', 'max', 'min', 'new', 'panic', 'print', 'println', 'real', 'recover',
]);

export class Inference {
  /** The offset a call starts at → the calls that start there, the innermost first. */
  readonly calls = new Map<number, CallTarget[]>();
  private scope = new Scope(null);
  private env: Env;

  constructor(private readonly types: GoTypes, private readonly file: GoFile) {
    this.env = this.envWith(null);
  }

  private envWith(params: ReadonlyMap<string, T> | null): Env {
    return { file: this.file, params, local: undefined };
  }

  /** What a type written here means, by the scope as it is now. */
  private here(): Env {
    const scope = this.scope;
    if (!scope.up && scope.names.size === 0) return this.env;
    return { ...this.env, local: (name) => {
      const b = scope.get(name);
      return b === undefined ? undefined : b.type ? b.t : false;
    } };
  }

  // ── from where ──

  run(fn: Func, body: readonly Stmt[]): void {
    const { recv, sig } = this.types.project.headOf(fn);
    let env = this.types.receiverEnv(fn.file, { recv, sig }, null);
    if (env.params && recv) {
      // In the method itself the receiver's type parameters stand for any type they allow.
      const of = this.types.written(stripped(recv.t), { file: fn.file, params: null });
      const declared = of?.k === 'named' ? of.d : null;
      const list = [...env.params.keys()].map((name, i): Param => ({ name, t: declared?.n.typeParams[i]?.t ?? { k: 'id', at: 0, name: 'any' } }));
      env = this.types.withTypeParams(list, { file: declared?.file ?? fn.file, params: null });
      env = { file: fn.file, params: env.params };
    }
    if (sig.typeParams.length > 0) env = this.types.withTypeParams(sig.typeParams, env);
    this.env = { ...env, local: undefined };
    if (recv) this.bindParams([recv], false);
    this.signature(sig);
    this.block(body);
  }

  /** The values of a package's `var`. */
  runValues(values: readonly Expr[]): void {
    for (const v of values) this.value(v);
  }

  private signature(sig: Signature): void {
    this.bindParams(sig.params, sig.variadic);
    this.bindParams(sig.results, false);
  }

  private bindParams(list: readonly Param[], variadic: boolean): void {
    const env = this.here();
    list.forEach((p, i) => {
      if (!p.name) return;
      const [t, from] = this.types.reading(() => this.types.written(p.t, env) ?? null);
      this.bind(p.name, variadic && i === list.length - 1 ? listOf(t) : t, from);
    });
  }

  private bind(name: string, t: T, from: ReadonlySet<string> | null, type = false): void {
    if (name !== '_' && name !== '') this.scope.names.set(name, { t, type, from });
  }

  // ── statements ──

  private within(run: () => void): void {
    this.scope = new Scope(this.scope);
    run();
    this.scope = this.scope.up!;
  }

  private block(body: readonly Stmt[]): void {
    this.within(() => { for (const s of body) this.stmt(s); });
  }

  private stmt(s: Stmt | null): void {
    if (!s) return;
    switch (s.k) {
      case 'do': for (const x of s.xs) this.value(x); return;
      case 'define': this.define(s.names, s.values, true); return;
      case 'var':
        if (s.t) {
          const env = this.here();
          const [t, from] = this.types.reading(() => this.types.written(s.t!, env) ?? null);
          for (const v of s.values) this.value(v);
          for (const name of s.names) this.bind(name, t, from);
        } else this.define(s.names, s.values, false);
        return;
      case 'type': {
        // Its own name is known inside it.
        const d = { n: s.n, file: this.file, env: undefined as unknown };
        const t: T = s.n.alias ? null : { k: 'named', d, args: [] };
        this.bind(s.n.name, t, null, true);
        d.env = this.here();
        if (s.n.alias) this.bind(s.n.name, this.types.written(s.n.t, d.env as Env) ?? null, null, true);
        return;
      }
      case 'block': this.block(s.body); return;
      case 'if':
        this.within(() => {
          this.stmt(s.init);
          if (s.cond) this.value(s.cond);
          this.block(s.then);
          this.stmt(s.or);
        });
        return;
      case 'for':
        this.within(() => {
          this.stmt(s.init);
          if (s.cond) this.value(s.cond);
          this.stmt(s.post);
          this.block(s.body);
        });
        return;
      case 'range':
        this.within(() => {
          for (const x of s.targets) this.value(x);
          const [[key, of], from] = this.types.reading(() => this.types.ranged(this.value(s.x)));
          if (s.names[0]) this.bind(s.names[0], key, from);
          if (s.names[1]) this.bind(s.names[1], of, from);
          this.block(s.body);
        });
        return;
      case 'switch':
        this.within(() => {
          this.stmt(s.init);
          if (s.tag) this.value(s.tag);
          for (const c of s.clauses) this.within(() => { for (const x of c.xs) this.value(x); this.block(c.body); });
        });
        return;
      case 'types':
        this.within(() => {
          this.stmt(s.init);
          const [whole, from] = this.types.reading(() => this.value(s.x));
          for (const c of s.clauses) {
            this.within(() => {
              if (s.name) {
                const env = this.here();
                const only = c.types.length === 1 && !(c.types[0]!.k === 'id' && c.types[0]!.name === 'nil') ? c.types[0]! : null;
                if (only) this.bind(s.name, ...this.types.reading(() => this.types.written(only, env) ?? null));
                else this.bind(s.name, whole, from);
              }
              this.block(c.body);
            });
          }
        });
        return;
      case 'select':
        for (const c of s.clauses) this.within(() => { this.stmt(c.comm); this.block(c.body); });
    }
  }

  /** `a, b := …`, or with `var`: `again` keeps a name that the scope already has. */
  private define(names: readonly string[], values: readonly Expr[], again: boolean): void {
    const put = (name: string, t: T, from: ReadonlySet<string> | null): void => {
      if (!(again && this.scope.names.has(name))) this.bind(name, t, from);
    };
    if (values.length === names.length) {
      // All are read before any is named.
      const read = values.map((v) => this.types.reading(() => this.value(v)));
      names.forEach((name, i) => put(name, ...read[i]!));
      return;
    }
    const v = values[0];
    if (!v) { for (const name of names) put(name, null, null); return; }
    const [all, from] = this.types.reading(() => this.shared(v, names.length));
    names.forEach((name, i) => put(name, all[i]!, from));
  }

  /** What one value gives each of several names: `a, err := f()`, `v, ok := m[k]`, `<-c`, `x.(T)`. */
  private shared(v: Expr, names: number): readonly T[] {
    const all = this.results(v);
    if (all.length === names) return all;
    const first = all[0] ?? null;
    // The second of two is a bool, but for a call that nothing is known of.
    const rest = v.k === 'call' && first === null ? null : OUTSIDE;
    return Array.from({ length: names }, (_, i) => (i === 0 ? first : rest));
  }

  // ── expressions ──

  /** The type of an expression's value, each call in it noted. `want`: the type an element with none written has. */
  private value(e: Expr, want: T = null): T {
    const all = this.results(e, want);
    return all.length > 0 ? all[0]! : OUTSIDE;
  }

  /** The types of its values: a call may have none or several. */
  private results(e: Expr, want: T = null): readonly T[] {
    return e.k === 'call' ? this.call(e) : [this.single(e, want)];
  }

  private single(e: Expr, want: T): T {
    switch (e.k) {
      case 'id': {
        const b = this.scope.get(e.name);
        if (b) { this.readFrom(b); return b.type ? null : b.t; }
        return this.topLevel(e.name)?.t ?? (e.name === 'nil' || e.name === 'true' || e.name === 'false' || e.name === 'iota' ? OUTSIDE : null);
      }
      case 'lit': return OUTSIDE;
      case 'sel': return this.selected(e).t;
      case 'index': {
        const fn = this.generic(e);
        if (fn) return fn.t;
        const t = this.value(e.x);
        for (const a of e.args) if (!this.isType(a)) this.value(a);
        return this.types.element(t);
      }
      case 'slice': {
        for (const b of e.bounds) this.value(b);
        const t = this.value(e.x);
        const u = t?.k === 'pointer' ? this.types.under(t.of) : null;
        return u?.k === 'list' ? u : t;
      }
      case 'star': {
        const t = this.value(e.x);
        const u = t?.k === 'pointer' ? t : this.types.under(t);
        return u?.k === 'pointer' ? u.of : u?.k === 'outside' ? OUTSIDE : null;
      }
      case 'unary': {
        const t = this.value(e.x);
        if (e.op === '&') return pointerTo(t);
        if (e.op === '<-') { const u = this.types.under(t); return u?.k === 'chan' ? u.of : u?.k === 'outside' ? OUTSIDE : null; }
        return t;
      }
      case 'binary': {
        const x = this.value(e.x);
        const y = this.value(e.y);
        return /^(?:[<>=!]=|[<>]|&&|\|\|)$/.test(e.op) ? OUTSIDE : x?.k === 'outside' ? y : x;
      }
      case 'paren': return this.value(e.x, want);
      case 'assert': {
        this.value(e.x);
        return e.t ? this.types.written(e.t, this.here()) ?? null : null;
      }
      case 'composite': {
        const t = e.t ? this.types.written(e.t, this.here()) ?? null : want;
        const u = this.types.under(t?.k === 'pointer' ? t.of : t);
        for (const { key, value } of e.elements) {
          if (u?.k === 'map') { if (key) this.value(key, u.key); this.value(value, u.of); continue; }
          // A struct's key is a field, and an array's an index.
          if (key && !(key.k === 'id' && u?.k !== 'list')) this.value(key);
          this.value(value, u?.k === 'list' ? u.of : null);
        }
        return t;
      }
      case 'closure': {
        const t = this.types.signature(e.sig, this.here());
        this.within(() => { this.signature(e.sig); this.block(e.body); });
        return t;
      }
      default: return null;
    }
  }

  private readFrom(b: Binding): void {
    if (b.from) this.types.noteAll(b.from);
  }

  private isType(e: Expr): boolean {
    switch (e.k) {
      case 'id': case 'sel': case 'index': return this.types.written(e, this.here()) !== undefined;
      case 'star': case 'paren': return this.isType(e.x);
      case 'list': case 'map': case 'chan': case 'func': case 'struct': case 'interface': return true;
      default: return false;
    }
  }

  // ── names ──

  /** A function or value that a bare name means at the top of the package, or through a dot import. */
  private topLevel(name: string): { fn: Func | Value | null; t: T } | undefined {
    const own = this.inPackage(this.file.pkg, name);
    if (own) return own;
    let outside = false;
    for (const pkg of this.types.project.dotImports(this.file)) {
      if (pkg === 'unread') return undefined;
      if (pkg === 'outside') outside = true;
      else if (/^\p{Lu}/u.test(name)) { const hit = this.inPackage(pkg, name); if (hit) return hit; }
    }
    return outside && /^\p{Lu}/u.test(name) ? { fn: null, t: OUTSIDE } : undefined;
  }

  private inPackage(pkg: Package, name: string): { fn: Func | Value | null; t: T } | undefined {
    const { project } = this.types;
    const fn = project.built(pkg.funcs.get(name), this.file);
    if (fn) return { fn: pkg.std ? null : fn, t: this.types.typeOf(fn) };
    const v = project.built(pkg.values.get(name), this.file);
    return v ? { fn: v, t: this.typeOfValue(v) } : undefined;
  }

  /** The type of a package's `var` or `const`: the one written, or its value's. */
  private typeOfValue(v: Value): T {
    this.types.note(v.file);
    return this.types.once(v, () => this.readValue(v));
  }

  private readValue(v: Value): T {
    const env: Env = { file: v.file, params: null };
    if (v.n.t) return this.types.written(v.n.t, env) ?? null;
    const src = v.n.values && this.types.project.textOf(v.file);
    if (!src) return null;
    const values = parseGoValues(src, v.n.values!);
    const there = new Inference(this.types, v.file);
    if (values.length === v.n.names.length) return there.value(values[v.i]!);
    return there.shared(values[0]!, v.n.names.length)[v.i]!;
  }

  /** The package that what is before a `.` names; null for a value, or a type. */
  private packageOf(x: Expr): Import | null {
    return x.k === 'id' && !this.scope.get(x.name) ? this.types.project.importNamed(x.name, this.file) : null;
  }

  /** What `x.name` is: of a package, of a type (`T.Method`), or of a value. */
  private selected(e: Extract<Expr, { k: 'sel' }>): Callee {
    const { types } = this;
    const { name } = e;
    const pkg = this.packageOf(e.x);
    if (pkg === 'outside') return { fn: null, how: 'package', name, t: OUTSIDE };
    if (pkg === 'unread') return { fn: undefined, how: 'package', name, t: null };
    if (pkg) {
      const hit = /^\p{Lu}/u.test(name) ? this.inPackage(pkg, name) : undefined;
      return { fn: hit ? hit.fn : pkg.std ? null : undefined, how: 'package', name, t: hit ? hit.t : pkg.std ? OUTSIDE : null };
    }
    const type = e.x.k === 'id' || e.x.k === 'paren' || e.x.k === 'sel' || e.x.k === 'index' || e.x.k === 'star' ? types.written(e.x, this.here()) : undefined;
    if (type !== undefined) {
      const m = types.member(type, name, this.file);
      if (m?.k !== 'method') return { fn: m ? null : undefined, how: 'method', name, t: m ? OUTSIDE : null };
      const t = m.t as FuncType;
      return { fn: m.fn.file.pkg.std ? null : m.fn, how: 'method', name, t: { ...t, params: [type, ...t.params] } };
    }
    if (e.x.k === 'id' && !this.scope.get(e.x.name) && !this.topLevel(e.x.name) && types.project.mayBePackage(this.file)) {
      return { fn: null, how: 'package', name, t: OUTSIDE };
    }
    const m = types.member(this.value(e.x), name, this.file);
    if (!m) return { fn: undefined, how: 'method', name, t: null };
    if (m.k === 'outside') return { fn: null, how: 'method', name, t: OUTSIDE };
    if (m.k === 'field') return { fn: null, how: 'method', name, t: m.t };
    return { fn: m.fn.file.pkg.std ? null : m.fn, how: 'method', name, t: m.t };
  }

  /** `f[T]`: a generic function with its type arguments written. */
  private generic(e: Extract<Expr, { k: 'index' }>): Callee | null {
    const x = e.x.k === 'paren' ? e.x.x : e.x;
    let c: Callee | null = null;
    if (x.k === 'id' && !this.scope.get(x.name)) {
      const hit = this.topLevel(x.name);
      if (hit?.t?.k === 'func' && hit.t.typeParams.length > 0) c = { ...hit, how: 'name', name: x.name };
    } else if (x.k === 'sel' && this.packageOf(x.x)) {
      // `pkg.F[T]`, and not the index of a value or an outside generic type.
      const hit = this.selected(x);
      if (hit.t?.k === 'outside' || (hit.t?.k === 'func' && hit.t.typeParams.length > 0)) c = hit;
    }
    if (!c) return null;
    const env = this.here();
    const given = e.args.map((a) => this.types.written(a, env) ?? null);
    if (c.t?.k === 'func') return { ...c, t: this.types.instantiate(c.t, given, null) };
    return { ...c, t: c.t?.k === 'outside' && given.some(mayHoldOurs) ? null : c.t };
  }

  private callee(f: Expr): Callee {
    switch (f.k) {
      case 'paren': return this.callee(f.x);
      case 'id': {
        const b = this.scope.get(f.name);
        if (b) { this.readFrom(b); return { fn: null, how: 'name', name: f.name, t: b.t }; }
        const hit = this.topLevel(f.name);
        return { fn: hit ? hit.fn : undefined, how: 'name', name: f.name, t: hit ? hit.t : null };
      }
      case 'sel': return this.selected(f);
      case 'index': {
        const fn = this.generic(f);
        if (fn) return fn;
      }
    }
    return { fn: null, how: 'name', name: '', t: this.value(f) };
  }

  private call(e: Extract<Expr, { k: 'call' }>): readonly T[] {
    const { types } = this;
    const bare = e.f.k === 'id' && !this.scope.get(e.f.name) ? e.f.name : null;
    if (bare !== null && BUILTINS.has(bare) && !this.topLevel(bare)) return [this.builtin(bare, e.args)];
    // A conversion. (Of an outside package's names it can't be told which are types, nor does it matter.)
    if (!this.isOutside(e.f) && this.isType(e.f)) {
      for (const a of e.args) this.value(a);
      return [types.written(e.f, this.here()) ?? null];
    }
    const [callee, from] = this.types.reading(() => this.callee(e.f));
    const noted: CallTarget = { name: callee.name, fn: callee.fn, how: callee.how, from: callee.how === 'method' ? from : NO_FILES };
    const here = this.calls.get(e.at);
    if (here) here.push(noted); else this.calls.set(e.at, [noted]);
    // A call's several results may be another's arguments.
    const args = e.args.length === 1 ? this.results(e.args[0]!) : e.args.map((a) => this.value(a));
    const t = types.under(callee.t);
    if (t?.k === 'func') return types.instantiate(t, [], args, e.spread).results;
    if (t?.k !== 'outside') return [null];
    // Another module's generic function may hand back what it was given.
    return callee.how === 'package' && args.some(mayHoldOurs) && this.isThirdParty(e.f) ? [null] : [OUTSIDE];
  }

  /** Whether a call's function is an outside package's. */
  private isOutside(f: Expr): boolean {
    while (f.k === 'paren' || f.k === 'index') f = f.x;
    return f.k === 'sel' && this.packageOf(f.x) === 'outside';
  }

  /** Whether it is one of no standard package. */
  private isThirdParty(f: Expr): boolean {
    while (f.k === 'paren' || f.k === 'index') f = f.x;
    return f.k !== 'sel' || f.x.k !== 'id' || !this.types.project.isStandard(f.x.name, this.file);
  }

  private builtin(name: string, args: readonly Expr[]): T {
    const first = args[0];
    if ((name === 'new' || name === 'make') && first && this.isType(first)) {
      for (const a of args.slice(1)) this.value(a);
      const t = this.types.written(first, this.here()) ?? null;
      return name === 'new' ? pointerTo(t) : t;
    }
    const ts = args.map((a) => this.value(a));
    if (name === 'new') return pointerTo(ts[0] ?? null);
    return name === 'append' || name === 'min' || name === 'max' ? ts[0] ?? null : OUTSIDE;
  }
}

const stripped = (t: Expr): Expr => (t.k === 'star' || t.k === 'paren' || t.k === 'index' ? stripped(t.x) : t);
