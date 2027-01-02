/**
 * The types of Go values, and what can be asked of one: the method or field a
 * name selects, what `range` or an index hands out, and what a generic
 * function's results are for the arguments of a call.
 *
 * A type is one of the project's, or built from one; `OUTSIDE`, which covers
 * everything that has no method of the project's (`string`, `error`,
 * `*http.Request`); or null, for not known.
 */
import type { Func, GoFile, GoProject, TypeDecl } from './project';
import type { Expr, FuncHead, Param, Signature } from './syntax';

export type Type =
  | { k: 'outside' }
  | { k: 'named'; d: TypeDecl; args: readonly T[] }
  | { k: 'pointer' | 'list' | 'chan'; of: T }
  | { k: 'map'; key: T; of: T }
  | FuncType
  | { k: 'struct'; n: Extract<Expr, { k: 'struct' }>; env: Env }
  | { k: 'interface'; n: Extract<Expr, { k: 'interface' }>; env: Env }
  /** What a constraint allows: `~int | ~string`. */
  | { k: 'union'; of: readonly T[] }
  | TypeParam;
/** Null where it isn't known. */
export type T = Type | null;
export interface FuncType { k: 'func'; params: readonly T[]; variadic: boolean; results: readonly T[]; typeParams: readonly TypeParam[] }
export interface TypeParam { k: 'param'; name: string; /** Its constraint, read when asked for: it may name the parameters beside it. */ is: () => T }

/** What names mean where a type is written. */
export interface Env {
  file: GoFile;
  params: ReadonlyMap<string, T> | null;
  /** The types a function declares around it; false for a name that is a value there. */
  local?: (name: string) => T | undefined | false;
}

export const OUTSIDE: Type = { k: 'outside' };
const PREDECLARED: ReadonlySet<string> = new Set([
  'any', 'bool', 'byte', 'comparable', 'complex64', 'complex128', 'error', 'float32', 'float64', 'int', 'int8', 'int16',
  'int32', 'int64', 'rune', 'string', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr',
]);
const MAX_DEPTH = 24;
export const NO_FILES: ReadonlySet<string> = new Set();

/** What a name selects on a value: a method, with its type where it was declared for; a field; something of an outside type's. */
export type Member =
  | { k: 'method'; fn: Func; t: T }
  | { k: 'field'; t: T }
  | { k: 'outside' };

export class GoTypes {
  /** The files that what was asked since was read from (see reading); null for none so far. */
  read: Set<string> | null = null;

  constructor(readonly project: GoProject) {}

  // ── what is written ──

  /** The type an expression writes; undefined when it is no type. */
  written(e: Expr, env: Env, depth = 0): T | undefined {
    if (depth > MAX_DEPTH) return null;
    const sub = (x: Expr): T => this.written(x, env, depth + 1) ?? null;
    switch (e.k) {
      case 'id': return this.typeNamed(e.name, env);
      case 'sel': {
        if (e.x.k !== 'id' || this.isValue(e.x.name, env)) return undefined;
        const pkg = this.project.importNamed(e.x.name, env.file);
        if (!pkg) return undefined;
        if (pkg === 'outside') return /^\p{Lu}/u.test(e.name) ? OUTSIDE : undefined;
        if (pkg === 'unread') return undefined;
        const d = this.project.built(pkg.types.get(e.name), env.file);
        return d ? this.declared(d, []) : pkg.std && !pkg.funcs.has(e.name) ? OUTSIDE : undefined;
      }
      case 'index': {
        const d = this.genericType(e.x, env);
        if (d === undefined) return undefined;
        if (d === null) return this.outsideOf(e.args.map(sub));
        return this.declared(d, e.args.map(sub));
      }
      case 'star': {
        const of = this.written(e.x, env, depth + 1);
        return of === undefined ? undefined : pointerTo(of);
      }
      case 'paren': return this.written(e.x, env, depth + 1);
      case 'list': return listOf(sub(e.of));
      case 'chan': { const of = sub(e.of); return of?.k === 'outside' ? OUTSIDE : { k: 'chan', of }; }
      case 'map': { const key = sub(e.key), of = sub(e.of); return key?.k === 'outside' && of?.k === 'outside' ? OUTSIDE : { k: 'map', key, of }; }
      case 'func': return this.signature(e.sig, env);
      case 'struct': return { k: 'struct', n: e, env };
      case 'interface': return e.methods.length === 0 && e.embeds.length === 0 ? OUTSIDE : { k: 'interface', n: e, env };
      case 'unary': return e.op === '~' ? sub(e.x) : undefined;
      case 'binary': {
        if (e.op !== '|') return undefined;
        const x = sub(e.x);
        return { k: 'union', of: [...(x?.k === 'union' ? x.of : [x]), sub(e.y)] };
      }
      default: return undefined;
    }
  }

  private isValue(name: string, env: Env): boolean {
    return env.local !== undefined && env.local(name) !== undefined;
  }

  private typeNamed(name: string, env: Env): T | undefined {
    const param = env.params?.get(name);
    if (param !== undefined) return param;
    const local = env.local?.(name);
    if (local === false) return undefined;
    if (local !== undefined) return local;
    const d = this.declaredType(name, env.file);
    if (d) return d === 'outside' ? OUTSIDE : this.declared(d, []);
    return PREDECLARED.has(name) ? OUTSIDE : undefined;
  }

  /** The type a bare name means at the top of a file. */
  private declaredType(name: string, file: GoFile): TypeDecl | 'outside' | undefined {
    const own = this.project.built(file.pkg.types.get(name), file);
    if (own) return own;
    for (const pkg of this.project.dotImports(file)) {
      const d = typeof pkg === 'string' ? undefined : this.project.built(pkg.types.get(name), file);
      if (d) return d;
    }
    return undefined;
  }

  /** The type that type arguments are written for; null for an outside one. */
  private genericType(x: Expr, env: Env): TypeDecl | null | undefined {
    if (x.k === 'id') {
      const local = env.local?.(x.name);
      if (local === false) return undefined;
      if (local) return local.k === 'named' ? local.d : undefined;
      const d = this.declaredType(x.name, env.file);
      return d === 'outside' ? null : d;
    }
    if (x.k !== 'sel' || x.x.k !== 'id' || this.isValue(x.x.name, env)) return undefined;
    const pkg = this.project.importNamed(x.x.name, env.file);
    if (pkg === null || pkg === 'unread') return undefined;
    if (pkg === 'outside') return null;
    return this.project.built(pkg.types.get(x.name), env.file);
  }

  /** An outside generic type: what it hands out may be one of its arguments. */
  private outsideOf(args: readonly T[]): T {
    return args.every((a) => a?.k === 'outside') ? OUTSIDE : null;
  }

  /** A declared type, an alias by what it stands for. */
  private declared(d: TypeDecl, args: readonly T[]): T {
    this.note(d.file);
    if (!d.n.alias) return { k: 'named', d, args };
    if (args.length > 0) return this.written(d.n.t, this.envOf(d, args)) ?? null;
    return this.once(d, () => this.written(d.n.t, this.envOf(d, args)) ?? null);
  }

  private envOf(d: TypeDecl, args: readonly T[]): Env {
    const env = d.env as Env | undefined;
    if (d.n.typeParams.length === 0) return env ?? { file: d.file, params: null };
    const params = new Map<string, T>(env?.params ?? []);
    d.n.typeParams.forEach((p, i) => params.set(p.name, args[i] ?? null));
    return { file: d.file, params, local: env?.local };
  }

  note(file: GoFile): void {
    if (file.path) (this.read ??= new Set()).add(file.path);
  }

  /** What was kept of an answer is read again. */
  noteAll(files: ReadonlySet<string>): void {
    if (files.size === 0) return;
    this.read ??= new Set();
    for (const f of files) this.read.add(f);
  }

  /** What `ask` finds, and the files it was read from; those around it have read them too. */
  reading<R>(ask: () => R): readonly [R, ReadonlySet<string>] {
    const outer = this.read;
    this.read = null;
    let mine: ReadonlySet<string> = NO_FILES;
    try {
      const found = ask();
      mine = this.read ?? NO_FILES;
      return [found, mine];
    } finally {
      this.read = outer;
      this.noteAll(mine);
    }
  }

  /** What `ask` finds, kept with the declaration it is about, as are the files it was read from. */
  once(of: { memo?: unknown }, ask: () => T): T {
    let kept = of.memo as readonly [T, ReadonlySet<string>] | undefined;
    if (!kept) {
      // One that is asked about itself doesn't know.
      of.memo = [null, NO_FILES];
      of.memo = kept = this.reading(ask);
      return kept[0];
    }
    this.noteAll(kept[1]);
    return kept[0];
  }

  signature(sig: Signature, env: Env): FuncType {
    let inner = env;
    let typeParams: TypeParam[] = [];
    if (sig.typeParams.length > 0) {
      inner = this.withTypeParams(sig.typeParams, env);
      typeParams = sig.typeParams.map((p) => inner.params!.get(p.name) as TypeParam);
    }
    const all = (ps: readonly Param[]): T[] => ps.map((p) => this.written(p.t, inner) ?? null);
    return { k: 'func', params: all(sig.params), variadic: sig.variadic, results: all(sig.results), typeParams };
  }

  /** `env` with a declaration's type parameters. */
  withTypeParams(list: readonly Param[], env: Env): Env {
    const params = new Map<string, T>(env.params ?? []);
    const inner: Env = { file: env.file, params, local: env.local };
    for (const p of list) {
      let is: T | undefined;
      params.set(p.name, { k: 'param', name: p.name, is: () => {
        if (is === undefined) { is = null; is = this.written(p.t, inner) ?? null; }
        return is;
      } });
    }
    return inner;
  }

  private readonly generics = new WeakMap<Func, FuncHead>();

  /** What a function or a method is, `recv` being the type it is called on. */
  typeOf(fn: Func, recv: T = null): FuncType {
    this.note(fn.file);
    // A generic type's method is read for each of its type arguments.
    const generic = this.generics.get(fn);
    if (generic) return this.signature(generic.sig, this.receiverEnv(fn.file, generic, recv));
    if (fn.memo) return this.once(fn, () => null) as FuncType;
    const head = this.project.headOf(fn);
    const env = this.receiverEnv(fn.file, head, recv);
    if (!env.params) return this.once(fn, () => this.signature(head.sig, env)) as FuncType;
    this.generics.set(fn, head);
    return this.signature(head.sig, env);
  }

  /** The names of a receiver's type arguments (`func (s *Store[K, V])`), for the type a method is called on. */
  receiverEnv(file: GoFile, head: FuncHead, recv: T): Env {
    let t = head.recv?.t;
    while (t?.k === 'star' || t?.k === 'paren') t = t.x;
    if (t?.k !== 'index') return { file, params: null };
    const of = recv?.k === 'pointer' ? recv.of : recv;
    const args = of?.k === 'named' ? of.args : [];
    const params = new Map<string, T>();
    t.args.forEach((a, i) => { if (a.k === 'id') params.set(a.name, args[i] ?? null); });
    return { file, params };
  }

  // ── what is asked ──

  /** What a type is made of, past its name: a struct, an interface, a slice. */
  under(t: T, depth = 0): T {
    if (depth > MAX_DEPTH) return null;
    if (t?.k === 'param') return this.core(t, depth);
    if (t?.k !== 'named') return t;
    this.note(t.d.file);
    if (t.args.length > 0 || t.d.n.typeParams.length > 0) return this.under(this.written(t.d.n.t, this.envOf(t.d, t.args)) ?? null, depth + 1);
    const { d } = t;
    return this.once(d, () => this.under(this.written(d.n.t, this.envOf(d, [])) ?? null, depth + 1));
  }

  /** The one shape that all types a parameter allows have: a slice for `~[]E`. */
  private core(p: TypeParam, depth: number): T {
    let is = p.is();
    for (let i = 0; i < 4 && is?.k === 'interface' && is.n.methods.length + is.n.embeds.length > 0; i++) {
      const terms: T[] = is.n.embeds.map((e) => this.written(e, (is as { env: Env }).env) ?? null);
      const term = terms.find((x) => x !== null && this.under(x, depth + 1)?.k !== 'interface');
      if (!term) return is;
      is = term;
    }
    if (is?.k === 'union') is = is.of[0] ?? null;
    return this.under(is, depth + 1);
  }

  /**
   * The method or field `name` selects on a value, by Go's rule: the
   * shallowest, through what is embedded. `from`: the file that asks, by which
   * a method with a declaration for each build target is told.
   */
  member(t: T, name: string, from?: GoFile): Member | null {
    let level: T[] = [t?.k === 'pointer' ? t.of : t];
    const seen = new Set<unknown>();
    let unknown = false;
    let outside = false;
    for (let depth = 0; level.length > 0 && depth < MAX_DEPTH; depth++) {
      const next: T[] = [];
      for (let at of level) {
        if (at?.k === 'pointer') at = at.of;
        if (at === null) { unknown = true; continue; }
        if (at.k === 'outside') { outside = true; continue; }
        if (at.k === 'param') {
          // A value of a type parameter has the methods its constraint asks for.
          const is = at.is();
          if (is?.k === 'union') { next.push(this.under(at)); continue; }
          at = is;
          if (at === null) { unknown = true; continue; }
          if (at.k === 'outside') { outside = true; continue; }
        }
        if (at.k === 'named') {
          if (seen.has(at.d)) continue;
          seen.add(at.d);
          const fn = this.project.built(at.d.env ? undefined : at.d.file.pkg.methods.get(`${at.d.n.name}.${name}`), from ?? at.d.file);
          if (fn) return { k: 'method', fn, t: this.typeOf(fn, at) };
          if (!at.d.env && this.project.declaredUnread(at.d, name)) return null;
        }
        const shape = this.under(at);
        if (shape?.k === 'struct') {
          for (const f of shape.n.fields) {
            if (f.name === name) return { k: 'field', t: this.written(f.t, shape.env) ?? null };
            if (f.embedded) next.push(this.written(f.t, shape.env) ?? null);
          }
        } else if (shape?.k === 'interface') {
          const m = shape.n.methods.find((x) => x.name === name);
          if (m) return { k: 'method', fn: this.asked(shape, m), t: this.signature(m.sig, shape.env) };
          for (const e of shape.n.embeds) next.push(this.written(e, shape.env) ?? null);
        } else if (shape === null) unknown = true;
        else if (shape.k === 'outside') {
          // `type ID string` has the methods it declares; `type Handler http.Handler` has those of the other.
          outside = true;
        }
      }
      level = next;
    }
    return unknown ? null : outside ? { k: 'outside' } : null;
  }

  private readonly asks = new WeakMap<object, Func>();
  private asked(of: Extract<Type, { k: 'interface' }>, m: { name: string; at: number; sig: Signature }): Func {
    let fn = this.asks.get(m);
    if (!fn) this.asks.set(m, (fn = { n: { k: 'func', name: m.name, at: m.at, recv: null, body: null }, file: of.env.file, of: of.n }));
    return fn;
  }

  /** What an index hands out. */
  element(t: T): T {
    let u = this.under(t);
    if (u?.k === 'pointer') u = this.under(u.of);
    return u?.k === 'list' || u?.k === 'map' ? u.of : u?.k === 'outside' ? OUTSIDE : null;
  }

  /** What `range` hands out. */
  ranged(t: T): readonly [T, T] {
    let u = this.under(t);
    if (u?.k === 'pointer') u = this.under(u.of);
    switch (u?.k) {
      case 'outside': return [OUTSIDE, OUTSIDE];
      case 'list': return [OUTSIDE, u.of];
      case 'map': return [u.key, u.of];
      case 'chan': return [u.of, null];
      case 'func': {
        const yields = this.under(u.params[0] ?? null);
        return yields?.k === 'func' ? [yields.params[0] ?? null, yields.params[1] ?? null] : [null, null];
      }
      default: return [null, null];
    }
  }

  /**
   * A function's type with its type parameters filled in, from what is written
   * for them and from the arguments. Without arguments, as in `F[int]`, those
   * that nothing is written for stay.
   */
  instantiate(f: FuncType, given: readonly T[], args: readonly T[] | null, spread = false): FuncType {
    if (f.typeParams.length === 0) return f;
    const bound = new Map<TypeParam, T>();
    f.typeParams.forEach((p, i) => { if (i < given.length) bound.set(p, given[i]!); });
    const last = f.params.length - 1;
    args?.forEach((a, i) => this.unify(f.params[Math.min(i, last)] ?? null, spread && i >= last ? this.element(a) : a, bound, f.typeParams));
    // `S ~[]E`: what S is says what E is.
    for (const p of f.typeParams) if (bound.get(p)) this.unify(this.term(p), this.under(bound.get(p)!), bound, f.typeParams);
    if (args) for (const p of f.typeParams) if (!bound.has(p)) bound.set(p, null);
    const fill = (t: T): T => this.fill(t, bound);
    return { k: 'func', params: f.params.map(fill), variadic: f.variadic, results: f.results.map(fill), typeParams: f.typeParams.filter((p) => !bound.has(p)) };
  }

  /** The shape a constraint of one term writes. */
  private term(p: TypeParam): T {
    const is = p.is();
    return is?.k === 'interface' || is?.k === 'union' ? null : is;
  }

  private unify(p: T, a: T, bound: Map<TypeParam, T>, of: readonly TypeParam[], depth = 0): void {
    if (!p || !a || depth > MAX_DEPTH) return;
    const go = (x: T, y: T): void => this.unify(x, y, bound, of, depth + 1);
    if (p.k === 'param') {
      if (of.includes(p) && !bound.get(p)) bound.set(p, a);
      return;
    }
    // Nothing of the project's goes in, so nothing comes out.
    if (a.k === 'outside') {
      if (p.k === 'named') p.args.forEach((x) => go(x, a));
      else if (p.k === 'pointer' || p.k === 'list' || p.k === 'chan') go(p.of, a);
      else if (p.k === 'map') { go(p.key, a); go(p.of, a); }
      else if (p.k === 'func') { p.params.forEach((x) => go(x, a)); p.results.forEach((x) => go(x, a)); }
      return;
    }
    if (p.k === 'named') {
      if (a.k === 'named' && a.d === p.d) p.args.forEach((x, i) => go(x, a.args[i] ?? null));
      else if (p.args.length > 0) {
        const u = this.under(p);
        if (u?.k !== 'interface') go(u, this.under(a));
        // `Store[T]` for an argument that has its methods.
        else for (const m of u.n.methods) {
          const has = this.member(a, m.name);
          if (has?.k === 'method') go(this.signature(m.sig, u.env), has.t);
        }
      }
      return;
    }
    const u = a.k === 'named' || a.k === 'param' ? this.under(a) : a;
    if (!u) return;
    if (p.k === 'map' && u.k === 'map') { go(p.key, u.key); go(p.of, u.of); }
    else if (p.k === 'func' && u.k === 'func') { p.params.forEach((x, i) => go(x, u.params[i] ?? null)); p.results.forEach((x, i) => go(x, u.results[i] ?? null)); }
    else if ((p.k === 'pointer' || p.k === 'list' || p.k === 'chan') && u.k === p.k) go(p.of, u.of);
  }

  private fill(t: T, bound: ReadonlyMap<TypeParam, T>, depth = 0): T {
    if (!t || depth > MAX_DEPTH) return t;
    const go = (x: T): T => this.fill(x, bound, depth + 1);
    switch (t.k) {
      case 'param': return bound.has(t) ? bound.get(t)! : t;
      case 'named': return t.args.length === 0 ? t : { k: 'named', d: t.d, args: t.args.map(go) };
      case 'pointer': return pointerTo(go(t.of));
      case 'list': return listOf(go(t.of));
      case 'chan': return { k: 'chan', of: go(t.of) };
      case 'map': return { k: 'map', key: go(t.key), of: go(t.of) };
      case 'func': return { k: 'func', params: t.params.map(go), variadic: t.variadic, results: t.results.map(go), typeParams: t.typeParams };
      case 'struct': case 'interface': {
        if (!t.env.params) return t;
        const params = new Map<string, T>();
        for (const [name, x] of t.env.params) params.set(name, go(x));
        return { k: t.k, n: t.n as never, env: { ...t.env, params } };
      }
      default: return t;
    }
  }
}

export const pointerTo = (of: T): T => (of?.k === 'outside' ? OUTSIDE : { k: 'pointer', of });
export const listOf = (of: T): T => (of?.k === 'outside' ? OUTSIDE : { k: 'list', of });
/** Whether anything of the project's may be in a type. */
export function mayHoldOurs(t: T): boolean {
  switch (t?.k) {
    case 'outside': return false;
    case 'pointer': case 'list': case 'chan': return mayHoldOurs(t.of);
    case 'map': return mayHoldOurs(t.key) || mayHoldOurs(t.of);
    case 'func': return t.params.some(mayHoldOurs) || t.results.some(mayHoldOurs);
    case 'struct': return t.n.fields.length > 0;
    default: return true;
  }
}
