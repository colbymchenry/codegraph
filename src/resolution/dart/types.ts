/**
 * Dart's types as far as they say which member a call reaches: classes with
 * their type arguments, functions, records and type variables, what a class
 * inherits, and which extensions add to a type. Whether a value may be null
 * says nothing about that, so `T?` is `T` here.
 *
 * Two of them are about what is not known, and differ: `out` is a type of the
 * SDK or of a package that is not in the project, so that none of its members
 * is the project's; `?` is a type that could not be told.
 */
import { OUTSIDE, type Cls, type DartFile, type DartProject, type Entry, type Fn, type Var } from './project';
import type { Param, TypeParam, TypeSyn } from './syntax';

export type Ty =
  | { readonly k: 'cls'; readonly cls: Cls; readonly args: readonly Ty[] }
  | FnTy
  | { readonly k: 'record'; readonly pos: readonly Ty[]; readonly named: ReadonlyArray<readonly [string, Ty]> }
  | { readonly k: 'tv'; readonly p: TypeParam; readonly env: Env }
  /** Of outside the project; `holds` where a type of the project is among its arguments, which what it gives may be. */
  | { readonly k: 'out'; readonly name: string; readonly holds?: boolean }
  | { readonly k: 'dynamic' | 'void' | 'never' | '?' };
export interface FnTy { readonly k: 'fn'; readonly tparams: readonly TypeParam[]; readonly params: readonly ParamTy[]; readonly ret: Ty }
export interface ParamTy { readonly name: string; readonly named: boolean; readonly ty: Ty }

export const UNKNOWN: Ty = { k: '?' };
export const DYNAMIC: Ty = { k: 'dynamic' };
export const VOID: Ty = { k: 'void' };
export const NEVER: Ty = { k: 'never' };

/** Where a type is written: its file, and the type parameters in reach. */
export interface Env { readonly file: DartFile; readonly vars: ReadonlyMap<string, TypeParam> }

export type Subst = ReadonlyMap<TypeParam, Ty>;

/** A member with the class that declares it and that class's type arguments. */
export interface Found { readonly e: Entry; readonly args: readonly Ty[] }
/** What looking for a member came to: it, `out` where it is an outside type's, `?` where that can't be told, null where there is none. */
export type Lookup = Found | 'out' | '?' | null;

interface Supers {
  /** The classes a class is one of, itself first, each with its arguments in the terms of the class's own parameters. */
  readonly all: ReadonlyMap<Cls, readonly Ty[]>;
  /** The names of outside types among them, and whether one was not found at all. */
  readonly out: readonly string[];
  /** Whether one of those has a type of the project among its arguments. */
  readonly holds: boolean;
  readonly lost: boolean;
}

const MAX_DEPTH = 40;
/** The SDK's types that no other type is one of. */
const FINAL: ReadonlySet<string> = new Set(['String', 'int', 'double', 'num', 'bool', 'Null', 'DateTime', 'Duration', 'Uri', 'Type', 'Function', 'Record', 'Enum']);

export class DartTypes {
  /** The type a variable has from its initializer: ./infer.ts reads that. */
  initializer: (v: Var) => Ty = () => UNKNOWN;
  private readonly clsEnvs = new Map<Cls, Env>();
  private readonly fnEnvs = new Map<Fn, Env>();
  private readonly fileEnvs = new Map<DartFile, Env>();
  private readonly directs = new Map<Cls, { readonly mixins: readonly Ty[]; readonly up: Ty | null; readonly says: readonly Ty[] }>();
  private readonly supers = new Map<Cls, Kept<Supers>>();
  private readonly members = new Map<Cls, Map<string, Kept<Lookup>>>();
  private readonly sigs = new Map<Fn, Kept<FnTy>>();
  private readonly vars = new Map<Var, Kept<Ty>>();
  private depth = 0;

  /** The project's files that the type at hand was read from. */
  reads = new Set<string>();

  constructor(readonly project: DartProject) {}

  private note(file: DartFile): void { if (!file.outside) this.reads.add(file.path); }

  /** What `f` gives for `key`, with the files it was read from; `meanwhile` is the answer while it is being worked out. */
  private once<K, V>(of: Map<K, Kept<V>>, key: K, meanwhile: V, f: () => V): V {
    let kept = of.get(key);
    if (!kept) {
      of.set(key, { value: meanwhile, from: NOWHERE });
      const outer = this.reads;
      const own = (this.reads = new Set());
      try { kept = { value: f(), from: own.size > 0 ? own : NOWHERE }; } finally { this.reads = outer; }
      of.set(key, kept);
    }
    for (const path of kept.from) this.reads.add(path);
    return kept.value;
  }

  // ── the SDK's own types ──

  core(name: string, ...args: Ty[]): Ty {
    const e = this.project.sdk.names.get(name)?.[0];
    return e?.k === 'type' ? { k: 'cls', cls: e.cls, args: e.cls.d.tparams.map((_, i) => args[i] ?? UNKNOWN) } : { k: 'out', name };
  }
  isCore(t: Ty, name: string): boolean { return t.k === 'cls' && t.cls.d.name === name && t.cls.file === this.project.sdk; }

  // ── from what is written ──

  envOfFile(file: DartFile): Env {
    let e = this.fileEnvs.get(file);
    if (!e) this.fileEnvs.set(file, (e = { file, vars: new Map() }));
    return e;
  }

  envOf(cls: Cls): Env {
    let e = this.clsEnvs.get(cls);
    if (!e) this.clsEnvs.set(cls, (e = this.within(this.envOfFile(cls.file), cls.d.tparams)));
    return e;
  }

  envOfEntry(e: Entry): Env {
    const outer = e.cls ? this.envOf(e.cls) : this.envOfFile(e.file);
    if (e.k === 'var' || e.n.tparams.length === 0) return outer;
    let env = this.fnEnvs.get(e);
    if (!env) this.fnEnvs.set(e, (env = this.within(outer, e.n.tparams)));
    return env;
  }

  within(env: Env, tparams: readonly TypeParam[]): Env {
    if (tparams.length === 0) return env;
    const vars = new Map(env.vars);
    for (const p of tparams) vars.set(p.name, p);
    const inner: Env = { file: env.file, vars };
    for (const p of tparams) this.home.set(p, inner);
    return inner;
  }

  /** Where each type parameter's bound is read. */
  private readonly home = new WeakMap<TypeParam, Env>();

  /** What a type parameter has to be at least. */
  boundary(p: TypeParam): Ty | null { const env = this.home.get(p); return p.bound && env ? this.type(p.bound, env) : null; }

  tv(p: TypeParam): Ty { return { k: 'tv', p, env: this.home.get(p)! }; }

  type(t: TypeSyn | null, env: Env): Ty {
    if (!t) return UNKNOWN;
    if (++this.depth > MAX_DEPTH) { this.depth--; return UNKNOWN; }
    try {
      switch (t.k) {
        case 'fn': {
          const inner = this.within(env, t.tparams);
          return { k: 'fn', tparams: t.tparams, params: t.params.map((p) => this.param(p, inner)), ret: t.ret ? this.type(t.ret, inner) : DYNAMIC };
        }
        case 'record': return { k: 'record', pos: t.pos.map((x) => this.type(x, env)), named: t.named.map(([n, x]) => [n, this.type(x, env)] as const) };
        case 'name': return this.named(t, env);
      }
    } finally {
      this.depth--;
    }
  }

  private param(p: Param, env: Env): ParamTy { return { name: p.name, named: p.named, ty: p.type ? this.type(p.type, env) : DYNAMIC }; }

  private named(t: TypeSyn & { k: 'name' }, env: Env): Ty {
    if (t.prefix === null) {
      const v = env.vars.get(t.name);
      if (v) return { k: 'tv', p: v, env: this.home.get(v) ?? env };
      switch (t.name) {
        case 'dynamic': return DYNAMIC;
        case 'void': return VOID;
        case 'Never': case 'Null': return NEVER;
      }
    }
    const found = this.project.lookup(env.file, t.prefix ?? '', t.name);
    if (found === OUTSIDE) return { k: 'out', name: t.name, holds: t.args.some((a) => inside(this.type(a, env))) };
    for (const e of found ?? []) {
      if (e.k === 'type') return this.instance(e.cls, t.args.map((a) => this.type(a, env)));
      if (e.k === 'alias') {
        this.note(e.file);
        const inner = this.within(this.envOfFile(e.file), e.d.tparams);
        const aliased = this.type(e.d.type, inner);
        return e.d.tparams.length === 0 ? aliased : this.subst(aliased, new Map(e.d.tparams.map((p, i) => [p, t.args[i] ? this.type(t.args[i]!, env) : DYNAMIC])));
      }
    }
    return UNKNOWN;
  }

  /** A class with its arguments; those left out are their bounds, or dynamic. */
  instance(cls: Cls, args: readonly Ty[]): Ty {
    return { k: 'cls', cls, args: cls.d.tparams.map((p, i) => args[i] ?? this.boundOf(p, cls)) };
  }

  private boundOf(p: TypeParam, cls: Cls): Ty {
    if (!p.bound) return DYNAMIC;
    const b = this.type(p.bound, this.envOf(cls));
    return b.k === 'cls' || b.k === 'out' ? b : DYNAMIC;
  }

  /** A class as its own body sees it. */
  self(cls: Cls): Ty {
    if (cls.d.k === 'extension') return this.type(cls.d.on[0] ?? null, this.envOf(cls));
    this.envOf(cls);
    return { k: 'cls', cls, args: cls.d.tparams.map((p) => this.tv(p)) };
  }

  subst(t: Ty, map: Subst): Ty {
    if (map.size === 0) return t;
    switch (t.k) {
      case 'tv': return map.get(t.p) ?? t;
      case 'cls': return t.args.length === 0 ? t : { k: 'cls', cls: t.cls, args: t.args.map((a) => this.subst(a, map)) };
      case 'fn': return { k: 'fn', tparams: t.tparams, params: t.params.map((p) => ({ ...p, ty: this.subst(p.ty, map) })), ret: this.subst(t.ret, map) };
      case 'record': return { k: 'record', pos: t.pos.map((a) => this.subst(a, map)), named: t.named.map(([n, a]) => [n, this.subst(a, map)] as const) };
      default: return t;
    }
  }

  argsOf(cls: Cls, args: readonly Ty[]): Subst {
    return new Map(cls.d.tparams.map((p, i) => [p, args[i] ?? UNKNOWN]));
  }

  /** A type variable's value is at least its bound. */
  bare(t: Ty): Ty {
    for (let i = 0; t.k === 'tv' && i < 8; i++) t = t.p.bound ? this.type(t.p.bound, t.env) : this.core('Object');
    return t;
  }

  // ── what a class inherits ──

  /** What a class is made on: what it takes its members from, the last first, then what it only says it is. */
  private direct(cls: Cls): { readonly mixins: readonly Ty[]; readonly up: Ty | null; readonly says: readonly Ty[] } {
    let out = this.directs.get(cls);
    if (!out) {
      const env = this.envOf(cls);
      const d = cls.d;
      const says = [...(d.k === 'mixin' ? d.on : []), ...d.interfaces].map((t) => this.type(t, env));
      if (d.k === 'enum') says.push(this.core('Enum'));
      out = { mixins: [...d.mixins].reverse().map((t) => this.type(t, env)), up: d.super && this.type(d.super, env), says };
      this.directs.set(cls, out);
    }
    return out;
  }

  private above(cls: Cls): Ty[] { const d = this.direct(cls); return [...d.mixins, ...(d.up ? [d.up] : []), ...d.says]; }

  supersOf(cls: Cls): Supers {
    return this.once(this.supers, cls, NO_SUPERS, () => this.superOf(cls));
  }

  private superOf(cls: Cls): Supers {
    const all = new Map<Cls, readonly Ty[]>();
    const out: string[] = [];
    let lost = false;
    let holds = false;
    const go = (c: Cls, args: readonly Ty[]): void => {
      if (all.has(c)) return;
      all.set(c, args);
      this.note(c.file);
      const map = this.argsOf(c, args);
      for (const t of this.above(c)) {
        const s = this.subst(t, map);
        if (s.k === 'cls') go(s.cls, s.args);
        else if (s.k === 'out') { out.push(s.name); holds ||= s.holds === true; }
        else if (s.k === '?') lost = true;
      }
    };
    this.envOf(cls);
    go(cls, cls.d.tparams.map((p) => this.tv(p)));
    return { all, out, holds, lost };
  }

  /** The arguments `t` has as a `cls`; null where it is none. */
  as(t: Ty, cls: Cls): readonly Ty[] | null {
    t = this.bare(t);
    if (t.k !== 'cls') return null;
    if (t.cls === cls) return t.args;
    const args = this.supersOf(t.cls).all.get(cls);
    if (!args) return null;
    const map = this.argsOf(t.cls, t.args);
    return args.map((a) => this.subst(a, map));
  }

  asCore(t: Ty, name: string): readonly Ty[] | null {
    const e = this.project.sdk.names.get(name)?.[0];
    return e?.k === 'type' ? this.as(t, e.cls) : null;
  }

  /** The member `name` of a class's values, in the terms of the class's own parameters. `setter` asks for what is assigned to. */
  private memberOf(cls: Cls, name: string, setter: boolean, above: boolean): Lookup {
    const key = (setter ? '=' : '') + (above ? '^' : '') + name;
    let of = this.members.get(cls);
    if (!of) this.members.set(cls, (of = new Map()));
    // None, for a class that is its own ancestor.
    return this.once(of, key, null, () => this.findMember(cls, name, setter, above));
  }

  private findMember(cls: Cls, name: string, setter: boolean, above: boolean): Lookup {
    this.note(cls.file);
    let found: Lookup = null;
    const own = above ? undefined : pick(cls.inst.get(name), setter);
    if (own) { this.envOf(cls); found = { e: own, args: cls.d.tparams.map((p) => this.tv(p)) }; }
    const from = (t: Ty, how: 'own' | 'all'): void => {
      let r: Lookup;
      if (t.k === 'cls') {
        // Of a mixin, what it has itself: what it is mixed into comes before what it asks that to be.
        const e = how === 'own' ? pick(t.cls.inst.get(name), setter) : undefined;
        if (how === 'own') this.note(t.cls.file);
        if (e) this.envOf(t.cls);
        r = e ? { e, args: t.cls.d.tparams.map((p) => this.tv(p)) } : how === 'own' ? null : this.memberOf(t.cls, name, setter, false);
        if (r && typeof r !== 'string') { const map = this.argsOf(t.cls, t.args); r = { e: r.e, args: r.args.map((a) => this.subst(a, map)) }; }
        else if (r === null && t.cls.file.outside && t.cls.d.name !== 'Object' && t.cls.d.name !== 'Enum') r = 'out';
      } else r = t.k === 'out' ? 'out' : t.k === '?' ? '?' : null;
      // A member that is there is worth more than a supertype that could not be read.
      if (r && (typeof r !== 'string' || found !== '?')) found = r;
    };
    const d = this.direct(cls);
    const steps: Array<[Ty, 'own' | 'all']> = [...d.mixins.map((t) => [t, 'own'] as [Ty, 'own']), ...(d.up ? [[d.up, 'all'] as [Ty, 'all']] : []), ...[...d.mixins, ...d.says].map((t) => [t, 'all'] as [Ty, 'all'])];
    for (const [t, how] of steps) {
      if (found && typeof found !== 'string') break;
      from(t, how);
    }
    return found;
  }

  /** The member `name` a value of type `t` has of its own, with its class's arguments. */
  member(t: Ty, name: string, setter = false, above = false): Lookup {
    t = this.bare(t);
    if (t.k === 'out') return 'out';
    if (t.k === 'dynamic' || t.k === 'void' || t.k === 'never') return null;
    if (t.k === '?') return '?';
    if (t.k !== 'cls') return this.objectMember(name, setter);
    const r = this.memberOf(t.cls, name, setter, above);
    if (r === null) return this.objectMember(name, setter) ?? (t.cls.file.outside && t.cls.d.name !== 'Object' ? 'out' : null);
    if (typeof r === 'string') return this.objectMember(name, setter) ?? r;
    if (r.args.length === 0) return r;
    const map = this.argsOf(t.cls, t.args);
    return { e: r.e, args: r.args.map((a) => this.subst(a, map)) };
  }

  private objectMember(name: string, setter: boolean): Lookup {
    const o = this.project.sdk.names.get('Object')?.[0];
    const e = o?.k === 'type' ? pick(o.cls.inst.get(name), setter) : undefined;
    return e ? { e, args: [] } : null;
  }

  /** Whether what a value of type `t` has from outside the project may be one of the project's. */
  holds(t: Ty): boolean {
    t = this.bare(t);
    return t.k === 'out' ? t.holds === true : t.k === 'cls' && (t.cls.file.outside ? t.args.some(inside) : this.supersOf(t.cls).holds);
  }

  /** A static member or constructor of a class, by name. */
  static(cls: Cls, name: string, setter = false): Entry | undefined { return pick(cls.own.get(name), setter); }

  // ── what a member is ──

  /** A function's type, in the terms of its class's parameters. */
  sig(fn: Fn): FnTy {
    return this.once(this.sigs, fn, { k: 'fn', tparams: fn.n.tparams, params: [], ret: UNKNOWN }, () => this.signature(fn));
  }

  private signature(fn: Fn): FnTy {
    this.note(fn.file);
    const env = this.envOfEntry(fn);
    const n = fn.n;
    const made = n.what === 'constructor' || n.what === 'factory';
    // A method that doesn't say its types has those of the one it overrides.
    const untyped = !made && fn.cls && !n.static && (!n.ret || n.params.some((p) => !p.type));
    const over = untyped ? this.overridden(fn) : null;
    const from = over && typeof over !== 'string' ? over : null;
    const none = over === 'out' || over === '?' ? UNKNOWN : DYNAMIC;
    let positional = 0;
    const params = n.params.map((p): ParamTy => {
      const i = p.named ? -1 : positional++;
      if (p.type) return { ...this.param(p, env), name: made ? given(p) : p.name };
      let ty: Ty = none;
      if (p.of && made) ty = this.formal(fn, p, i);
      else if (from) ty = (p.named ? from.params.find((q) => q.named && q.name === p.name) : from.params.filter((q) => !q.named)[i])?.ty ?? DYNAMIC;
      return { name: made ? given(p) : p.name, named: p.named, ty };
    });
    const ret = made ? (fn.cls ? this.self(fn.cls) : UNKNOWN)
      : n.ret ? this.type(n.ret, env)
        : n.what === 'setter' ? VOID : from ? from.ret : none;
    return { k: 'fn', tparams: made ? fn.cls?.d.tparams ?? [] : n.tparams, params, ret };
  }

  /** What `fn` overrides, in the terms of its class. */
  private overridden(fn: Fn): FnTy | 'out' | '?' | null {
    const found = this.memberOf(fn.cls!, fn.n.name, fn.n.what === 'setter', true);
    if (!found || typeof found === 'string') return found;
    const map = found.e.cls ? this.argsOf(found.e.cls, found.args) : new Map<TypeParam, Ty>();
    if (found.e.k === 'var') {
      const ty = this.subst(this.varType(found.e), map);
      return { k: 'fn', tparams: [], params: [{ name: '', named: false, ty }], ret: ty };
    }
    const sig = this.sig(found.e);
    const own = fn.n.tparams;
    const renamed = new Map(map);
    sig.tparams.forEach((p, i) => { if (own[i]) renamed.set(p, this.tv(own[i]!)); });
    return this.subst(sig, renamed) as FnTy;
  }

  /** The type of a `this.x` or `super.x`. */
  private formal(fn: Fn, p: Param, i: number): Ty {
    const cls = fn.cls!;
    if (p.of === 'this') {
      const v = pick(cls.inst.get(p.name), false);
      return v?.k === 'var' ? this.varType(v) : UNKNOWN;
    }
    const up = cls.d.super ? this.type(cls.d.super, this.envOf(cls)) : UNKNOWN;
    if (up.k !== 'cls') return up.k === 'out' ? { k: 'out', name: '' } : UNKNOWN;
    const above = this.static(up.cls, '');
    if (above?.k !== 'fn') return UNKNOWN;
    const params = this.sig(above).params;
    const q = p.named ? params.find((x) => x.named && x.name === p.name) : params.filter((x) => !x.named)[i];
    return q ? this.subst(q.ty, this.argsOf(up.cls, up.args)) : UNKNOWN;
  }

  /** A variable's or field's type, in the terms of its class's parameters. */
  varType(v: Var): Ty {
    // Not known, for one that is initialized from itself.
    return this.once(this.vars, v, UNKNOWN, () => {
      this.note(v.file);
      if (v.n.type) return this.type(v.n.type, this.envOfEntry(v));
      const over = v.cls && !v.n.static ? this.memberOf(v.cls, v.n.name, false, true) : null;
      if (over && typeof over !== 'string') {
        const map = over.e.cls ? this.argsOf(over.e.cls, over.args) : new Map<TypeParam, Ty>();
        return this.subst(over.e.k === 'var' ? this.varType(over.e) : this.sig(over.e).ret, map);
      }
      return v.n.init ? this.initializer(v) : v.file.outside ? UNKNOWN : DYNAMIC;
    });
  }

  /** What reading a member gives: a field's or getter's value, a method as a function. */
  valueOf(f: Found): Ty {
    const t = f.e.k === 'var' ? this.varType(f.e) : f.e.n.what === 'getter' ? this.sig(f.e).ret : this.sig(f.e);
    return f.e.cls && f.args.length > 0 ? this.subst(t, this.argsOf(f.e.cls, f.args)) : t;
  }

  // ── how types compare ──

  /** Whether an `a` is a `b`: undefined where that can't be told. */
  isA(a: Ty, b: Ty): boolean | undefined {
    if (a === b || b.k === 'dynamic' || b.k === 'void' || a.k === 'never') return true;
    if (a.k === 'tv' && b.k === 'tv' && a.p === b.p) return true;
    if (b.k === 'tv') return false;
    a = this.bare(a);
    if (this.isCore(b, 'Object')) return true;
    if (a.k === '?' || b.k === '?') return undefined;
    if (a.k === 'dynamic' || a.k === 'void') return false;
    if (b.k === 'out') {
      // Of two outside types, one may be the other.
      if (a.k === 'out') return a.name !== '' && a.name === b.name ? true : undefined;
      if (a.k !== 'cls') return false;
      if (b.name === '') return undefined;
      const s = this.supersOf(a.cls);
      return s.out.includes(b.name) ? true : s.out.length > 0 || s.lost ? undefined : false;
    }
    if (b.k === 'fn') return a.k === 'fn' ? true : a.k === 'out' ? undefined : false;
    if (b.k === 'record') return a.k === 'record' && a.pos.length === b.pos.length && a.named.length === b.named.length;
    // A class outside the project is none of the project's.
    if (a.k === 'out') return b.k === 'cls' && a.name !== '' && (!b.cls.file.outside || FINAL.has(b.cls.d.name)) ? false : undefined;
    if (a.k !== 'cls' || b.k !== 'cls') return this.isCore(b, 'Function') ? a.k === 'fn' : this.isCore(b, 'Record') ? a.k === 'record' : false;
    const args = this.as(a, b.cls);
    if (!args) {
      if (this.isCore(b, 'FutureOr')) { const f = this.asCore(a, 'Future'); return this.isA(f ? f[0]! : a, b.args[0]!); }
      const s = this.supersOf(a.cls);
      return s.lost || s.out.length > 0 ? undefined : false;
    }
    let sure: boolean | undefined = true;
    for (let i = 0; i < args.length; i++) {
      const r = this.isA(args[i]!, b.args[i]!);
      if (r === false && args[i]!.k !== 'dynamic') return false;
      if (r !== true) sure = undefined;
    }
    return sure;
  }

  /** The type of a value that is one or the other. */
  join(a: Ty, b: Ty, depth = 0): Ty {
    if (a === b || b.k === 'never') return a;
    if (a.k === 'never') return b;
    if (a.k === '?' || b.k === '?') return UNKNOWN;
    if (a.k === 'dynamic' || b.k === 'dynamic') return DYNAMIC;
    if (this.isA(a, b)) return b;
    if (this.isA(b, a)) return a;
    const x = this.bare(a);
    const y = this.bare(b);
    if (x.k === 'cls' && y.k === 'cls') {
      const of = this.supersOf(y.cls);
      for (const [cls] of this.supersOf(x.cls).all) {
        if (cls.file === this.project.sdk && (cls.d.name === 'Object' || cls.d.name === 'Comparable')) continue;
        if (!of.all.has(cls)) continue;
        const p = this.as(x, cls)!;
        const q = this.as(y, cls)!;
        return { k: 'cls', cls, args: p.map((t, i) => depth > 3 ? DYNAMIC : this.join(t, q[i]!, depth + 1)) };
      }
      return of.out.length > 0 || of.lost ? UNKNOWN : this.core('Object');
    }
    return x.k === 'out' || y.k === 'out' ? UNKNOWN : this.core('Object');
  }

  /**
   * What `vars` have to be for an `a` to be taken where a `p` is asked for,
   * added to `sol`. A variable met with a type that isn't known is not known.
   */
  unify(p: Ty, a: Ty, vars: ReadonlySet<TypeParam>, sol: Map<TypeParam, Ty>): void {
    switch (p.k) {
      case 'tv': {
        if (!vars.has(p.p)) return;
        const had = sol.get(p.p);
        sol.set(p.p, had && had.k !== '?' ? (a.k === '?' ? had : this.join(had, a)) : a);
        return;
      }
      case 'cls': {
        if (p.args.length === 0) return;
        if (this.isCore(p, 'FutureOr')) {
          const f = this.asCore(a, 'Future') ?? this.asCore(a, 'FutureOr');
          this.unify(p.args[0]!, f ? f[0]! : a, vars, sol);
          return;
        }
        const args = a.k === '?' ? p.args.map(() => UNKNOWN) : this.as(a, p.cls) ?? (this.bare(a).k === 'out' ? p.args.map(() => UNKNOWN) : null);
        args?.forEach((x, i) => this.unify(p.args[i]!, x, vars, sol));
        return;
      }
      case 'fn': {
        if (a.k === 'cls') { const c = this.member(a, 'call'); if (c && typeof c !== 'string') a = this.valueOf(c); }
        if (a.k !== 'fn') { if (a.k === '?' || a.k === 'out') this.unify(p.ret, UNKNOWN, vars, sol); return; }
        this.unify(p.ret, a.ret, vars, sol);
        const pos = a.params.filter((x) => !x.named);
        let i = 0;
        for (const q of p.params) {
          const x = q.named ? a.params.find((y) => y.named && y.name === q.name) : pos[i++];
          // A closure's parameter without a type of its own has the one asked for.
          if (x && x.ty.k !== '?' && x.ty.k !== 'dynamic') this.unify(q.ty, x.ty, vars, sol);
        }
        return;
      }
      case 'record':
        if (a.k === '?') { for (const t of [...p.pos, ...p.named.map(([, t]) => t)]) this.unify(t, a, vars, sol); return; }
        if (a.k !== 'record') return;
        for (let i = 0; i < p.pos.length; i++) if (a.pos[i]) this.unify(p.pos[i]!, a.pos[i]!, vars, sol);
        for (const [n, t] of p.named) { const x = a.named.find(([m]) => m === n); if (x) this.unify(t, x[1], vars, sol); }
    }
  }

  /**
   * The extension in reach of `file` that gives a value of type `t` a member
   * `name`: with the member, and whether that is sure. `?` where one may.
   */
  extension(file: DartFile, t: Ty, name: string, setter = false): { found: Found; sure: boolean } | '?' | null {
    if (t.k === 'dynamic' || t.k === '?' || t.k === 'never') return null;
    let other = false;
    let best: { x: Cls; on: Ty; found: Found; sure: boolean } | null = null;
    for (const x of this.project.extensionsWith(file, name)) {
      const e = pick(x.inst.get(name), setter);
      if (!e) continue;
      const env = this.envOf(x);
      const sol = new Map<TypeParam, Ty>();
      const on = this.type(x.d.on[0] ?? null, env);
      this.unify(on, t, new Set(x.d.tparams), sol);
      const args = x.d.tparams.map((p) => sol.get(p) ?? (p.bound ? this.type(p.bound, env) : DYNAMIC));
      const at = this.subst(on, this.argsOf(x, args));
      // `on T`, with what T has to be: everything, or its bound.
      const fits = on.k === 'tv' && on.p.bound ? this.isA(t, this.subst(this.type(on.p.bound, env), this.argsOf(x, args))) : this.isA(t, at);
      if (fits === false) continue;
      // An outside type of another name: whether it is one of these isn't written in the project.
      if (t.k === 'out' && at.k === 'out' && t.name !== '' && t.name !== at.name) { other = true; continue; }
      const one = { x, on: at, found: { e, args }, sure: fits === true };
      if (!best || (one.sure && !best.sure)) { best = one; continue; }
      if (best.sure && !one.sure) continue;
      // The more specific of two, as Dart has it.
      if (this.isA(one.on, best.on) && !this.isA(best.on, one.on)) best = one;
    }
    return best ? { found: best.found, sure: best.sure } : other ? '?' : null;
  }
}

/** Whether a type of the project, or one that isn't known, is in `t`. */
export function inside(t: Ty): boolean {
  switch (t.k) {
    case '?': case 'tv': return true;
    case 'cls': return !t.cls.file.outside || t.args.some(inside);
    case 'out': return t.holds === true;
    case 'fn': return inside(t.ret);
    case 'record': return t.pos.some(inside) || t.named.some(([, x]) => inside(x));
    default: return false;
  }
}

/** What was worked out once, and the files it was read from. */
interface Kept<V> { readonly value: V; readonly from: ReadonlySet<string> }
const NOWHERE: ReadonlySet<string> = new Set();
const NO_SUPERS: Supers = { all: new Map(), out: [], holds: false, lost: true };

/** The name a constructor's argument for `p` has: `{this._size}` takes `size:`. */
function given(p: Param): string { return p.named ? p.name.replace(/^_/, '') : p.name; }

/** Of a getter, its setter and a field of one name, the one that is read, or assigned to. */
function pick(list: readonly Entry[] | undefined, setter: boolean): Entry | undefined {
  if (!list) return undefined;
  if (list.length === 1) { const e = list[0]!; return e.k === 'fn' && e.n.what === 'setter' && !setter ? undefined : e; }
  return list.find((e) => e.k === 'var' || (e.n.what === 'setter') === setter) ?? list[0];
}
