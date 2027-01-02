/**
 * The types of a Rust project and the questions asked of them: what a written
 * type names, whether two can be one, which impl of a trait a type has, what an
 * associated type comes to, and which method a call on a value reaches.
 *
 * This is the part of the compiler's reading that says who calls whom, cut to
 * size. Lifetimes, mutability, const generics and privacy are left out, as is
 * the proof that a program is right: it is taken to compile. What can't be
 * told is `unknown`, and whether it came from outside the project is kept with
 * it, since a value made by another crate is no project type, unless the crate
 * was handed one (`holds`): then it may be that, or something around it.
 */
import { variantOf, type Adt, type Alias, type Def, type Fn, type Impl, type RustProject, type Scope, type Trait } from './project';
import { RUST_INTEGER_FAMILIES, RUST_STD_OTHER_FUNCTIONS } from './std-library';
import type { ConstN, Generics, PathN, Seg, TyN } from './syntax';

export interface Param { name: string; ctx: Ctx }
export interface TraitRef { trait: Trait | string; args: Ty[]; assoc: Map<string, Ty> | null }
export interface Pred { ty: Ty; ref: TraitRef }

export interface Var { k: 'var'; to: Ty | null; lit?: 'int' | 'float' }
export type Ty =
  | { k: 'adt'; it: Adt; args: Ty[] }
  | { k: 'ext'; path: string; args: Ty[] }
  | { k: 'ref'; mut: boolean; ty: Ty }
  | { k: 'ptr'; ty: Ty }
  | { k: 'tuple'; tys: Ty[] }
  | { k: 'slice'; ty: Ty }
  | { k: 'array'; ty: Ty }
  | { k: 'prim'; name: string }
  | { k: 'never' }
  | { k: 'param'; p: Param }
  | { k: 'bounds'; dyn: boolean; refs: TraitRef[] }
  | { k: 'proj'; self: Ty; trait: Trait | string; args: Ty[]; name: string }
  /** `of`: the function it is, where that is known. */
  | { k: 'fn'; params: Ty[]; ret: Ty; of?: Method }
  | { k: 'closure'; params: Ty[]; ret: Ty }
  | Var
  /** `crate`: the one whose function gave it. */
  | { k: 'unknown'; outside: boolean; holds?: Ty[]; crate?: string };

/** What a name means inside an item: its generic parameters, `Self`, and the scope it is written in. */
export interface Ctx {
  up: Ctx | null;
  scope: Scope;
  generics: Generics;
  params: Map<string, Param>;
  self: Ty | null;
  trait: Trait | null;
  impl: Impl | null;
  /** What its generics and `where` clauses say, its parents' among them. */
  preds: Pred[] | null;
}

const NO_PARAMS: Ctx['params'] = new Map();
const NO_PREDS: Pred[] = [];

export interface Sig { self: Ty | null; params: Ty[]; ret: Ty; anon: Param[]; preds: Pred[] }

/** How a trait is met: by an impl, by a bound in force, or by the language. */
export interface Found { impl: Impl | null; map: Map<Param, Ty>; ref: TraitRef | null; sure: boolean }

export interface Method {
  fn: Fn;
  /** What the generics of the block around it stand for here. */
  map: Map<Param, Ty>;
  /** The type the method's trait is asked of, when it was found through one. */
  self: Ty | null;
  trait: Trait | null;
  args: Ty[];
  sure: boolean;
  /** Which impl it is, and whether it is one of the project's, the arguments of the call have to say. */
  open?: boolean;
}

export const UNKNOWN: Extract<Ty, { k: 'unknown' }> = { k: 'unknown', outside: false };
export const OUTSIDE: Extract<Ty, { k: 'unknown' }> = { k: 'unknown', outside: true };
export const UNIT: Ty = { k: 'tuple', tys: [] };
export const NEVER: Ty = { k: 'never' };
const PRIMS: ReadonlyMap<string, Ty> = new Map(['bool', 'char', 'str', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'f32', 'f64']
  .map((name) => [name, { k: 'prim', name }]));
export const prim = (name: string): Ty => PRIMS.get(name)!;
export const refTo = (ty: Ty, mut = false): Ty => ({ k: 'ref', mut, ty });
const NO_MAP: Map<Param, Ty> = new Map();
const NO_ARGS: Ty[] = [];
const INTS = /^[iu](?:8|16|32|64|128|size)$/;
const FLOATS = /^f(?:32|64)$/;
/** Traits every type has as far as a call goes. */
const AUTO = new Set(['Send', 'Sync', 'Sized', 'Unpin', 'UnwindSafe', 'RefUnwindSafe', 'Any', 'Freeze']);
/** Traits std's own types and the primitive ones have, by and large. */
const VALUE = new Set(['Clone', 'Copy', 'Debug', 'Display', 'PartialEq', 'Eq', 'PartialOrd', 'Ord', 'Hash', 'Default', 'LowerHex', 'UpperHex', 'Pointer', 'Binary', 'Sum', 'Product', 'Step', 'Error',
  'Add', 'Sub', 'Mul', 'Div', 'Rem', 'Neg', 'Not', 'BitAnd', 'BitOr', 'BitXor', 'Shl', 'Shr', 'AddAssign', 'SubAssign', 'BitOrAssign', 'Borrow', 'BorrowMut']);
/** std's types that can't be cloned: a `clone` through them is of what they hold. */
const NOT_CLONE = new Set(['MutexGuard', 'RwLockReadGuard', 'RwLockWriteGuard', 'Ref', 'RefMut', 'File', 'Mutex', 'RwLock', 'Receiver', 'Formatter', 'JoinHandle', 'Child', 'LazyLock', 'LazyCell']);
/** What a method's `self` may be wrapped in. */
const HOLDERS = new Set(['Box', 'Rc', 'Arc', 'Pin']);
const FN_TRAITS = new Set(['Fn', 'FnMut', 'FnOnce', 'AsyncFn', 'AsyncFnMut', 'AsyncFnOnce']);
const STD_OTHER = new Map(Object.entries(RUST_STD_OTHER_FUNCTIONS).map(([type, names]) => [type, new Set(names.split(' '))]));
const MAX_DEPTH = 5;
export const MAX_STEPS = 100_000;

export const traitName = (t: Trait | string): string => (typeof t === 'string' ? t.slice(t.lastIndexOf(':') + 1) : t.n.name);
export const sameAdt = (a: Adt, b: Adt): boolean => a === b || (a.n === b.n);
const sameTrait = (a: Trait | string, b: Trait | string): boolean => a === b ||
  (typeof a === 'string' ? typeof b === 'string' && traitName(a) === traitName(b) : typeof b !== 'string' && a.n === b.n);

let ids = 0;
const IDS = new WeakMap<object, string>();
/** A name of its own for a declaration. */
function idOf(of: object): string {
  let id = IDS.get(of);
  if (!id) IDS.set(of, (id = `#${++ids}`));
  return id;
}

/** Things by the head of the type they are for; `any`: for more than one. */
class Heads<T> {
  readonly any: T[] = [];
  private readonly all: T[] = [];
  private readonly by = new Map<string, T[]>();

  add(head: string | null, it: T): void {
    this.all.push(it);
    if (head === null) { this.any.push(it); return; }
    const list = this.by.get(head);
    if (list) list.push(it); else this.by.set(head, [it]);
  }

  *of(head: string | null): Generator<T> {
    if (head === null) { yield* this.all; return; }
    yield* this.by.get(head) ?? [];
    yield* this.any;
  }
}

export class RustTypes {
  private trail: Var[] = [];
  private probing = 0;
  private deep = 0;
  private readonly stdAdts = new Map<string, Adt | null>();
  private readonly stdTraits = new Map<string, Trait | null>();

  constructor(readonly project: RustProject) {}

  /** The files of the declarations that types were read from: what an answer rests on. */
  reads = new Set<string>();

  note(of: { file: string; std?: boolean }): void {
    if (!of.std) this.reads.add(of.file);
  }

  /** What was read for the answers that are kept: an alias behind a signature counts each time it is asked for. */
  private readonly behind = new WeakMap<object, ReadonlySet<string>>();

  private keep<T extends object>(read: () => T): T {
    const before = this.reads;
    this.reads = new Set();
    const out = read();
    if (this.reads.size > 0) this.behind.set(out, this.reads);
    this.reads = before;
    return this.kept(out);
  }

  /** An order of what is declared, which says nothing of a type yet: each of those asked about is read again. */
  private apart<T>(read: () => T): T {
    const before = this.reads;
    this.reads = new Set();
    const out = read();
    this.reads = before;
    return out;
  }

  private kept<T extends object>(out: T): T {
    for (const file of this.behind.get(out) ?? []) this.reads.add(file);
    return out;
  }

  // ── std's own ──

  stdAdt(...path: string[]): Adt | null {
    const key = path.join('::');
    let hit = this.stdAdts.get(key);
    if (hit === undefined) {
      const def = this.project.stdItem(...path);
      this.stdAdts.set(key, (hit = def?.k === 'adt' ? def.it : null));
    }
    return hit;
  }

  stdTrait(...path: string[]): Trait | null {
    const key = path.join('::');
    let hit = this.stdTraits.get(key);
    if (hit === undefined) {
      const def = this.project.stdItem(...path);
      this.stdTraits.set(key, (hit = def?.k === 'trait' ? def.it : null));
    }
    return hit;
  }

  std(path: string[], ...args: Ty[]): Ty {
    const it = this.stdAdt(...path);
    return it ? { k: 'adt', it, args } : OUTSIDE;
  }

  isStd(t: Ty, name: string): t is Extract<Ty, { k: 'adt' }> & { it: { std: true } } {
    return t.k === 'adt' && t.it.std && t.it.n.name === name;
  }

  // ── what is written ──

  ctxOf(owner: Fn | Impl | Trait | Adt | Alias): Ctx {
    if (owner.ctx) return this.kept(owner.ctx as Ctx);
    return this.keep(() => this.readCtx(owner));
  }

  private readCtx(owner: Fn | Impl | Trait | Adt | Alias): Ctx {
    const up = owner.e === 'fn' && owner.owner ? this.ctxOf(owner.owner) : null;
    const ctx: Ctx = { up, scope: owner.scope, generics: owner.n.generics, params: owner.e === 'trait' || owner.n.generics.params.length > 0 ? new Map() : NO_PARAMS, self: up?.self ?? null, trait: up?.trait ?? null, impl: up?.impl ?? null, preds: null };
    owner.ctx = ctx;
    for (const g of owner.n.generics.params) ctx.params.set(g.name, { name: g.name, ctx });
    if (owner.e === 'trait') {
      const self: Param = { name: 'Self', ctx };
      ctx.params.set('Self', self);
      ctx.self = { k: 'param', p: self };
      ctx.trait = owner;
    } else if (owner.e === 'impl') {
      ctx.impl = owner;
      ctx.self = UNKNOWN;
      ctx.self = this.lower(owner.n.self, ctx);
    } else if (owner.e === 'adt') {
      ctx.self = { k: 'adt', it: owner, args: [...ctx.params.values()].map((p) => ({ k: 'param', p })) };
    }
    return ctx;
  }

  private param(name: string, ctx: Ctx | null): Param | null {
    for (let c = ctx; c; c = c.up) {
      const p = c.params.get(name);
      if (p) return p;
    }
    return null;
  }

  /**
   * The type a written one names. `fresh`, in a body, stands for what is left
   * to be told (`_`, the arguments of `Vec::new`); `anon` for `impl Trait` in
   * a parameter's place.
   */
  lower(t: TyN, ctx: Ctx, fresh: (() => Ty) | null = null, anon: ((bounds: TyN[]) => Ty) | null = null): Ty {
    if (this.deep > 60) return UNKNOWN;
    this.deep++;
    try {
      switch (t.k) {
        case 'path': return this.lowerPath(t.path, ctx, fresh, anon);
        case 'ref': return { k: 'ref', mut: t.mut, ty: this.lower(t.ty, ctx, fresh, anon) };
        case 'ptr': return { k: 'ptr', ty: this.lower(t.ty, ctx, fresh, anon) };
        case 'tuple': return t.tys.length === 0 ? UNIT : { k: 'tuple', tys: t.tys.map((x) => this.lower(x, ctx, fresh, anon)) };
        case 'slice': return { k: 'slice', ty: this.lower(t.ty, ctx, fresh, anon) };
        case 'array': return { k: 'array', ty: this.lower(t.ty, ctx, fresh, anon) };
        case 'fn': return { k: 'fn', params: t.params.map((x) => this.lower(x, ctx, fresh)), ret: t.ret ? this.lower(t.ret, ctx, fresh) : UNIT };
        case 'never': return NEVER;
        case 'dyn': return { k: 'bounds', dyn: true, refs: this.lowerBounds(t.bounds, ctx, fresh) };
        case 'impl': return anon ? anon(t.bounds) : { k: 'bounds', dyn: false, refs: this.lowerBounds(t.bounds, ctx, fresh) };
        case 'infer': return fresh ? fresh() : UNKNOWN;
        default: return UNKNOWN;
      }
    } finally {
      this.deep--;
    }
  }

  lowerBounds(bounds: readonly TyN[], ctx: Ctx, fresh: (() => Ty) | null = null): TraitRef[] {
    const out: TraitRef[] = [];
    for (const b of bounds) {
      const ref = b.k === 'path' ? this.lowerTrait(b.path, ctx, fresh) : null;
      if (ref) out.push(ref);
    }
    return out;
  }

  /** The trait a bound or an impl writes, with its arguments. */
  lowerTrait(path: PathN, ctx: Ctx, fresh: (() => Ty) | null = null): TraitRef | null {
    if (path.self || path.segs.length === 0) return null;
    const last = path.segs[path.segs.length - 1]!;
    const names = path.segs.map((s) => s.name);
    const def = this.project.path(ctx.scope, names, path.global === true, 'type');
    if (def?.k === 'alias') {
      // `trait` aliases don't exist yet; a type alias here is a mistake of ours.
      return null;
    }
    const trait = def?.k === 'trait' ? def.it : def?.k === 'ext' ? def.path.join('::') : names.join('::');
    let assoc: Map<string, Ty> | null = null;
    if (last.fn) {
      const params: Ty = { k: 'tuple', tys: last.fn.params.map((p) => this.lower(p, ctx, fresh)) };
      return { trait, args: [params], assoc: new Map([['Output', last.fn.ret ? this.lower(last.fn.ret, ctx, fresh) : UNIT]]) };
    }
    for (const [name, ty] of last.assoc ?? []) (assoc ??= new Map()).set(name, this.lower(ty, ctx, fresh));
    return { trait, args: (last.args ?? []).map((a) => this.lower(a, ctx, fresh)), assoc };
  }

  private lowerPath(path: PathN, ctx: Ctx, fresh: (() => Ty) | null, anon: ((bounds: TyN[]) => Ty) | null): Ty {
    const { segs } = path;
    if (path.self) {
      const self = this.lower(path.self, ctx, fresh, anon);
      let ty: Ty = self;
      let i = 0;
      if (path.trait && segs.length > 0) {
        const ref = this.lowerTrait(path.trait, ctx, fresh);
        ty = ref ? { k: 'proj', self, trait: ref.trait, args: ref.args, name: segs[0]!.name } : UNKNOWN;
        i = 1;
      }
      for (; i < segs.length; i++) ty = this.assocType(ty, segs[i]!.name, ctx);
      return ty;
    }
    const first = segs[0]!;
    let base: Ty | null = null;
    if (!path.global) {
      if (first.name === 'Self') base = ctx.self ?? this.selfOf(ctx) ?? UNKNOWN;
      else {
        const p = this.param(first.name, ctx);
        if (p) base = { k: 'param', p };
      }
    }
    if (base) {
      for (let i = 1; i < segs.length; i++) base = this.assocType(base, segs[i]!.name, ctx);
      return base;
    }
    const def = this.project.path(ctx.scope, segs.map((s) => s.name), path.global === true, 'type');
    if (def) return this.defType(def, segs, ctx, fresh, anon) ?? UNKNOWN;
    if (segs.length === 1) return PRIMS.get(first.name) ?? UNKNOWN;
    // `Foo::Item`: an associated type of what the names before it name.
    const before = this.project.path(ctx.scope, segs.slice(0, -1).map((s) => s.name), path.global === true, 'type');
    const owner = before && this.defType(before, segs.slice(0, -1), ctx, fresh, anon);
    return owner ? this.assocType(owner, segs[segs.length - 1]!.name, ctx) : UNKNOWN;
  }

  private selfOf(ctx: Ctx): Ty | null {
    for (let c: Ctx | null = ctx; c; c = c.up) if (c.self) return c.self;
    return null;
  }

  /** The type a definition is, with the arguments written for it. */
  defType(def: Def, segs: readonly Seg[], ctx: Ctx, fresh: (() => Ty) | null, anon: ((bounds: TyN[]) => Ty) | null = null): Ty | null {
    const last = segs[segs.length - 1]!;
    const written = (def.k === 'variant' ? segs[segs.length - 2]?.args ?? last.args : last.args)?.map((a) => this.lower(a, ctx, fresh, anon));
    switch (def.k) {
      case 'adt': case 'variant': return { k: 'adt', it: def.it, args: this.fill(def.it, written, fresh) };
      case 'alias': {
        const alias = def.it;
        this.note(alias);
        if (alias.busy || !alias.n.ty) return UNKNOWN;
        alias.busy = true;
        try {
          const actx = this.ctxOf(alias);
          const args = this.fill(alias, written, fresh);
          const map = new Map<Param, Ty>();
          let i = 0;
          for (const p of actx.params.values()) map.set(p, args[i++] ?? UNKNOWN);
          return this.subst(this.lower(alias.n.ty, actx, fresh), map);
        } finally {
          alias.busy = false;
        }
      }
      case 'trait': return { k: 'bounds', dyn: true, refs: [{ trait: def.it, args: written ?? NO_ARGS, assoc: null }] };
      case 'ext':
        // `anyhow::Result<T>`: a crate's own short for std's, by its name.
        if (written && written.length > 0 && def.path[def.path.length - 1] === 'Result') return this.std(['result', 'Result'], written[0]!, written[1] ?? OUTSIDE);
        return { k: 'ext', path: def.path.join('::'), args: written ?? NO_ARGS };
      default: return null;
    }
  }

  /** The arguments of a generic type: the ones written, then its defaults. */
  private fill(it: Adt | Alias, written: Ty[] | undefined, fresh: (() => Ty) | null): Ty[] {
    const params = it.n.generics.params;
    if (params.length === 0) return NO_ARGS;
    const out: Ty[] = [];
    const ctx = this.ctxOf(it);
    for (let i = 0; i < params.length; i++) {
      const g = params[i]!;
      if (written && i < written.length) { out.push(written[i]!); continue; }
      if (g.def && (!fresh || written !== undefined)) {
        const map = new Map<Param, Ty>();
        params.slice(0, i).forEach((q, j) => map.set(ctx.params.get(q.name)!, out[j]!));
        out.push(this.subst(this.lower(g.def, ctx), map));
      } else out.push(fresh ? fresh() : UNKNOWN);
    }
    return out;
  }

  /** `T::Item`. */
  private assocType(self: Ty, name: string, ctx: Ctx): Ty {
    const s = this.shallow(self);
    if (s.k === 'adt' && s.it.n.kind === 'enum' && variantOf(s.it, name)) return s;
    // In an impl, `Self::Item` is the one it writes.
    for (let c: Ctx | null = ctx; c; c = c.up) {
      if (!c.impl || c.self !== self) continue;
      const own = c.impl.types.get(name);
      const ictx = this.ctxOf(c.impl);
      if (own?.ty) return this.lower(own.ty, ictx);
      const trait = this.project.traitOf(c.impl);
      if (trait) return { k: 'proj', self, trait, args: this.headerOf(c.impl).args, name };
    }
    if (s.k === 'param' || s.k === 'proj' || s.k === 'bounds') {
      let outside: TraitRef | null = null;
      for (const ref of this.boundsOn(s, ctx)) {
        const bound = ref.assoc?.get(name);
        if (bound) return bound;
        if (typeof ref.trait === 'string') outside ??= ref;
        else if (ref.trait.n.items.some((it) => it.k === 'alias' && it.name === name)) return { k: 'proj', self: s, trait: ref.trait, args: ref.args, name };
      }
      return outside ? { k: 'proj', self: s, trait: outside.trait, args: outside.args, name } : UNKNOWN;
    }
    return s.k === 'unknown' || s.k === 'ext' ? this.fromOutside([s]) : UNKNOWN;
  }

  /** Its own predicates and those of the items around it. */
  predsOf(ctx: Ctx): Pred[] {
    if (ctx.preds) return this.kept(ctx.preds);
    if (ctx.generics.params.length + ctx.generics.where.length === 0 && (ctx.up || !ctx.trait)) return (ctx.preds = ctx.up ? this.predsOf(ctx.up) : NO_PREDS);
    return this.keep(() => this.readPreds(ctx));
  }

  private readPreds(ctx: Ctx): Pred[] {
    const out: Pred[] = ctx.up ? [...this.predsOf(ctx.up)] : [];
    // While they are read, what has been read answers `T::Item` in the rest.
    ctx.preds = out;
    if (ctx.trait && !ctx.up) {
      const args: Ty[] = ctx.trait.n.generics.params.map((g) => ({ k: 'param', p: ctx.params.get(g.name)! }));
      out.push({ ty: ctx.self!, ref: { trait: ctx.trait, args, assoc: null } });
    }
    const take = (ty: Ty, bounds: readonly TyN[]): void => {
      for (const b of bounds) {
        const ref = b.k === 'path' ? this.lowerTrait(b.path, ctx) : null;
        if (!ref) continue;
        out.push({ ty, ref });
        const last = b.k === 'path' ? b.path.segs[b.path.segs.length - 1]! : null;
        for (const [name, inner] of last?.assocBounds ?? []) take({ k: 'proj', self: ty, trait: ref.trait, args: ref.args, name }, inner);
      }
    };
    // The plain bounds first: a `where` clause may go through them.
    for (const g of ctx.generics.params) if (!g.isConst) take({ k: 'param', p: ctx.params.get(g.name)! }, g.bounds);
    for (const w of ctx.generics.where) take(this.lower(w.ty, ctx), w.bounds);
    return out;
  }

  sigOf(fn: Fn): Sig {
    if (fn.sig) return this.kept(fn.sig as Sig);
    return this.keep(() => this.readSig(fn));
  }

  private readSig(fn: Fn): Sig {
    const ctx = this.ctxOf(fn);
    const anon: Param[] = [];
    const preds: Pred[] = [];
    const named = (bounds: TyN[]): Ty => {
      const p: Param = { name: `impl ${anon.length}`, ctx };
      anon.push(p);
      const ty: Ty = { k: 'param', p };
      for (const ref of this.lowerBounds(bounds, ctx)) preds.push({ ty, ref });
      return ty;
    };
    const params = fn.n.params.map((p) => this.lower(p.ty, ctx, null, named));
    let ret = fn.n.ret ? this.lower(fn.n.ret, ctx) : UNIT;
    if (fn.n.isAsync) ret = this.future(ret);
    const sig: Sig = { self: fn.n.self ? this.lower(fn.n.self, ctx) : null, params, ret, anon, preds };
    fn.sig = sig;
    return sig;
  }

  future(output: Ty): Ty {
    const trait = this.stdTrait('future', 'Future');
    return trait ? { k: 'bounds', dyn: false, refs: [{ trait, args: NO_ARGS, assoc: new Map([['Output', output]]) }] } : OUTSIDE;
  }

  /** What is in force inside a function: its own and its parents' predicates, and its `impl Trait` parameters'. */
  envOf(fn: Fn): Pred[] {
    return [...this.predsOf(this.ctxOf(fn)), ...this.sigOf(fn).preds];
  }

  headerOf(impl: Impl): { self: Ty; args: Ty[]; preds: Pred[] } {
    if (impl.header) return this.kept(impl.header as { self: Ty; args: Ty[]; preds: Pred[] });
    return this.keep(() => this.readHeader(impl));
  }

  private readHeader(impl: Impl): { self: Ty; args: Ty[]; preds: Pred[] } {
    const ctx = this.ctxOf(impl);
    const args = impl.n.trait ? this.lowerTrait(impl.n.trait, ctx)?.args ?? NO_ARGS : NO_ARGS;
    const header = { self: ctx.self!, args, preds: this.predsOf(ctx) };
    impl.header = header;
    return header;
  }

  /** A struct's fields, or a variant's, with its generics in place. */
  fieldsOf(t: Extract<Ty, { k: 'adt' }>, variant: string | null): Array<{ name: string; ty: Ty }> {
    this.note(t.it);
    const shapes = (t.it.shape ??= new Map<string, Array<{ name: string; ty: Ty }>>()) as Map<string, Array<{ name: string; ty: Ty }>>;
    const key = variant ?? '';
    let list = shapes.get(key);
    const ctx = this.ctxOf(t.it);
    if (!list) {
      const fields = variant === null ? t.it.n.fields : t.it.n.variants.find((v) => v.name === variant)?.fields ?? [];
      list = this.keep(() => fields.map((f) => ({ name: f.name, ty: this.lower(f.ty, ctx) })));
      shapes.set(key, list);
    } else this.kept(list);
    if (ctx.params.size === 0) return list;
    const map = this.adtMap(t);
    return list.map((f) => ({ name: f.name, ty: this.subst(f.ty, map) }));
  }

  adtMap(t: Extract<Ty, { k: 'adt' }>): Map<Param, Ty> {
    const map = new Map<Param, Ty>();
    let i = 0;
    for (const p of this.ctxOf(t.it).params.values()) map.set(p, t.args[i++] ?? UNKNOWN);
    return map;
  }

  // ── putting types together ──

  subst(t: Ty, map: ReadonlyMap<Param, Ty>): Ty {
    if (map.size === 0) return t;
    const go = (x: Ty): Ty => {
      switch (x.k) {
        case 'param': return map.get(x.p) ?? x;
        case 'adt': return x.args.length === 0 ? x : { k: 'adt', it: x.it, args: x.args.map(go) };
        case 'ext': return x.args.length === 0 ? x : { k: 'ext', path: x.path, args: x.args.map(go) };
        case 'ref': return { k: 'ref', mut: x.mut, ty: go(x.ty) };
        case 'ptr': case 'slice': case 'array': return { k: x.k, ty: go(x.ty) };
        case 'tuple': return x.tys.length === 0 ? x : { k: 'tuple', tys: x.tys.map(go) };
        case 'fn': case 'closure': return { k: x.k, params: x.params.map(go), ret: go(x.ret) };
        case 'bounds': return { k: 'bounds', dyn: x.dyn, refs: x.refs.map((r) => this.substRef(r, map)) };
        case 'proj': return { k: 'proj', self: go(x.self), trait: x.trait, args: x.args.map(go), name: x.name };
        case 'var': return x.to ? go(x.to) : x;
        default: return x;
      }
    };
    return go(t);
  }

  substRef(r: TraitRef, map: ReadonlyMap<Param, Ty>): TraitRef {
    return { trait: r.trait, args: r.args.map((a) => this.subst(a, map)), assoc: r.assoc && new Map([...r.assoc].map(([n, t]) => [n, this.subst(t, map)])) };
  }

  fresh(lit?: 'int' | 'float'): Ty {
    return { k: 'var', to: null, lit };
  }

  /** What is known of a type at its head: a variable's value, an associated type's. */
  shallow(t: Ty, env: readonly Pred[] = this.env): Ty {
    for (let i = 0; i < 24; i++) {
      if (t.k === 'var') {
        if (!t.to) return t;
        t = t.to;
      } else if (t.k === 'proj') {
        const next = this.projected(t, env);
        if (!next) return t;
        t = next;
      } else return t;
    }
    return UNKNOWN;
  }

  /** The trait of the impl or trait whose function is being read: in scope there without an import. */
  around: Trait | null = null;

  /** The predicates in force where types are being read: the function's whose body it is. */
  env: readonly Pred[] = [];

  /** Whether a type is made of the variable it is to be the value of. */
  private holdsItself(v: Var, t: Ty, depth: number): boolean {
    while (t.k === 'var') { if (t === v) return depth > 0; if (!t.to) return false; t = t.to; }
    if (depth > 8) return false;
    const any = (tys: readonly Ty[]): boolean => tys.some((x) => this.holdsItself(v, x, depth + 1));
    switch (t.k) {
      case 'adt': case 'ext': return any(t.args);
      case 'tuple': return any(t.tys);
      case 'ref': case 'ptr': case 'slice': case 'array': return this.holdsItself(v, t.ty, depth + 1);
      case 'fn': case 'closure': return any(t.params) || this.holdsItself(v, t.ret, depth + 1);
      case 'proj': return this.holdsItself(v, t.self, depth + 1) || any(t.args);
      default: return false;
    }
  }

  private bind(v: Var, to: Ty): void {
    v.to = this.holdsItself(v, to, 0) ? UNKNOWN : to;
    if (this.probing > 0) this.trail.push(v);
  }

  /** Run `f`, and undo what it bound. */
  probe<R>(f: () => R): R {
    const mark = this.trail.length;
    this.probing++;
    try {
      return f();
    } finally {
      this.probing--;
      while (this.trail.length > mark) this.trail.pop()!.to = null;
    }
  }

  /** Make two types one: 2 when they are, 1 when something unknown stands in the way, 0 when they differ. */
  unify(a: Ty, b: Ty): 0 | 1 | 2 {
    if (this.deep > 60) return 1;
    a = this.shallow(a);
    b = this.shallow(b);
    if (a === b) return 2;
    if (a.k === 'var') {
      if (b.k === 'var') {
        if (a.lit && !b.lit) { this.bind(b, a); return 2; }
        this.bind(a, b);
        return 2;
      }
      if (a.lit && !this.literalFits(a.lit, b)) return b.k === 'unknown' ? 1 : 0;
      if (b.k === 'unknown' && !b.outside && !b.holds) return 1;
      this.bind(a, b);
      return 2;
    }
    if (b.k === 'var') return this.unify(b, a);
    if (a.k === 'unknown' || b.k === 'unknown') return 1;
    if (a.k === 'never' || b.k === 'never') return 2;
    this.deep++;
    try {
      switch (a.k) {
        case 'adt':
          if (b.k !== 'adt' || !sameAdt(a.it, b.it)) return 0;
          return this.unifyAll(a.args, b.args);
        case 'ext':
          if (b.k !== 'ext' || traitName(a.path) !== traitName(b.path)) return 0;
          return Math.min(a.path === b.path ? 2 : 1, a.args.length === b.args.length ? this.unifyAll(a.args, b.args) : 1) as 0 | 1 | 2;
        case 'ref': return b.k === 'ref' ? this.unify(a.ty, b.ty) : 0;
        case 'ptr': case 'slice': case 'array': return b.k === a.k ? this.unify(a.ty, b.ty) : 0;
        case 'prim': return b.k === 'prim' && a.name === b.name ? 2 : 0;
        case 'tuple': return b.k === 'tuple' && a.tys.length === b.tys.length ? this.unifyAll(a.tys, b.tys) : 0;
        case 'param': return b.k === 'param' && a.p === b.p ? 2 : 0;
        case 'proj': return b.k === 'proj' && a.name === b.name && sameTrait(a.trait, b.trait) ? this.unify(a.self, b.self) : 0;
        case 'bounds': {
          if (b.k !== 'bounds' || a.dyn !== b.dyn) return 0;
          const [x, y] = [a.refs[0], b.refs[0]];
          if (!x || !y) return a.refs.length === b.refs.length ? 2 : 1;
          if (!sameTrait(x.trait, y.trait)) return 0;
          let all = this.unifyAll(x.args, y.args);
          for (const [name, t] of x.assoc ?? []) {
            const u = y.assoc?.get(name);
            if (u && all) all = Math.min(all, this.unify(t, u)) as 0 | 1 | 2;
          }
          return all;
        }
        case 'fn': case 'closure':
          if ((b.k !== 'fn' && b.k !== 'closure') || a.params.length !== b.params.length) return 0;
          return Math.min(this.unifyAll(a.params, b.params), this.unify(a.ret, b.ret)) as 0 | 1 | 2;
        default: return 0;
      }
    } finally {
      this.deep--;
    }
  }

  private unifyAll(a: readonly Ty[], b: readonly Ty[]): 0 | 1 | 2 {
    let all: 0 | 1 | 2 = 2;
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const one = this.unify(a[i]!, b[i]!);
      if (one === 0) return 0;
      if (one < all) all = one;
    }
    return all;
  }

  private literalFits(lit: 'int' | 'float', t: Ty): boolean {
    return (t.k === 'prim' && (lit === 'int' ? INTS : FLOATS).test(t.name)) || t.k === 'unknown';
  }

  /** Whether two types differ at their head, without binding anything. */
  private clash(a: Ty, b: Ty): boolean {
    if (a.k === 'var' && a.to) a = this.shallow(a);
    if (a.k === 'param' || a.k === 'var' || a.k === 'proj' || a.k === 'unknown' || b.k === 'var' || b.k === 'unknown' || b.k === 'never') return false;
    if (a.k !== b.k) return !((a.k === 'fn' && b.k === 'closure') || (a.k === 'closure' && b.k === 'fn'));
    switch (a.k) {
      case 'adt': return !sameAdt(a.it, (b as typeof a).it);
      case 'ext': return traitName(a.path) !== traitName((b as typeof a).path);
      case 'prim': return a.name !== (b as typeof a).name;
      case 'tuple': return a.tys.length !== (b as typeof a).tys.length;
      case 'ref': case 'slice': case 'array': case 'ptr': return this.clash(a.ty, this.shallow((b as typeof a).ty));
      default: return false;
    }
  }

  // ── traits ──

  /** A bound and the traits its trait extends, as said of `self`. */
  private *elaborate(ref: TraitRef, self: Ty, depth = 0): Generator<TraitRef> {
    yield ref;
    if (typeof ref.trait === 'string' || depth > 6) return;
    const trait = ref.trait;
    const ctx = this.ctxOf(trait);
    const supers = trait.supers ? this.kept(trait.supers as TraitRef[]) : this.keep(() => this.lowerBounds(trait.n.supers, ctx));
    trait.supers = supers;
    if (supers.length === 0) return;
    const map = this.traitMap(trait, self, ref.args);
    for (const s of supers) yield* this.elaborate(this.substRef(s, map), self, depth + 1);
  }

  traitMap(trait: Trait, self: Ty, args: readonly Ty[]): Map<Param, Ty> {
    const ctx = this.ctxOf(trait);
    const map = new Map<Param, Ty>([[ctx.params.get('Self')!, self]]);
    trait.n.generics.params.forEach((g, i) => {
      const p = ctx.params.get(g.name)!;
      map.set(p, args[i] ?? (g.def ? this.subst(this.lower(g.def, ctx), map) : UNKNOWN));
    });
    return map;
  }

  /** The traits a parameter, an associated type, a trait object or an `impl Trait` is known by. */
  boundsOn(t: Ty, ctxOrEnv: Ctx | readonly Pred[]): TraitRef[] {
    const out: TraitRef[] = [];
    if (t.k === 'bounds') {
      for (const ref of t.refs) out.push(...this.elaborate(ref, t));
      return out;
    }
    if (t.k !== 'param' && t.k !== 'proj') return out;
    const env = Array.isArray(ctxOrEnv) ? ctxOrEnv as readonly Pred[] : this.predsOf(ctxOrEnv as Ctx);
    for (const p of env) if (this.sameRigid(p.ty, t)) out.push(...this.elaborate(p.ref, t));
    if (t.k === 'proj' && typeof t.trait !== 'string') {
      const decl = t.trait.types.get(t.name);
      if (decl && decl.bounds.length > 0) {
        const map = this.traitMap(t.trait, t.self, t.args);
        for (const ref of this.lowerBounds(decl.bounds, this.ctxOf(t.trait))) out.push(...this.elaborate(this.substRef(ref, map), t));
      }
    }
    return out;
  }

  private sameRigid(a: Ty, b: Ty): boolean {
    if (a.k === 'var' && a.to) return this.sameRigid(a.to, b);
    if (b.k === 'var' && b.to) return this.sameRigid(a, b.to);
    if (a.k === 'param') return b.k === 'param' && a.p === b.p;
    if (a.k === 'proj') return b.k === 'proj' && a.name === b.name && sameTrait(a.trait, b.trait) && this.sameRigid(a.self, b.self);
    return false;
  }

  /**
   * How `self` meets a trait: null when it doesn't; 'many' when several impls
   * could be meant and nothing says which. The one found is made fact: its
   * variables are bound.
   */
  find(trait: Trait | string, self: Ty, args: readonly Ty[] | null, depth = 0): Found | 'many' | null {
    const t = this.shallow(self);
    const key = t.k === 'adt' || t.k === 'ref' || t.k === 'ext' || t.k === 'tuple' ? this.question(trait, t, args) : null;
    if (key === null) return this.seek(trait, t, args, depth);
    if (this.answersFor !== this.env) { this.answers.clear(); this.answersFrom.clear(); this.answersFor = this.env; }
    const known = this.answers.get(key);
    if (known !== undefined) {
      for (const file of this.answersFrom.get(key) ?? []) this.reads.add(file);
      if (known === null || known === 'many') return known;
      known.args.forEach((a, i) => this.unify(args![i]!, a));
      return known.found;
    }
    const cuts = this.cuts;
    const before = this.reads;
    const reads = (this.reads = new Set<string>());
    const found = this.seek(trait, t, args, depth);
    this.reads = before;
    for (const file of reads) before.add(file);
    if (reads.size > 0) this.answersFrom.set(key, reads);
    if (this.cuts !== cuts) return found; // short of the whole answer
    if (found === null || found === 'many') this.answers.set(key, found);
    else if (!found.ref) {
      const told = args ? args.map((a) => this.settled(a)) : [];
      const map = [...found.map].map(([p, a]) => [p, this.settled(a)] as const);
      if (told.every((a) => a !== null) && map.every(([, a]) => a !== null)) {
        this.answers.set(key, { found: { ...found, map: found.map.size > 0 ? new Map(map as Array<[Param, Ty]>) : found.map }, args: told as Ty[] });
      }
    }
    return found;
  }

  /** What `find` answered, in the surroundings it was last asked in: a type in a type in a type asks the same over and over. */
  private readonly answers = new Map<string, { found: Found; args: Ty[] } | 'many' | null>();
  private readonly answersFrom = new Map<string, ReadonlySet<string>>();
  private answersFor: readonly Pred[] | null = null;
  /** How often an answer was given up on for its depth. */
  private cuts = 0;

  /** What is asked of `find`, spelled out; null where a part of the type is still open. */
  private question(trait: Trait | string, self: Ty, args: readonly Ty[] | null): string | null {
    const on = this.spell(self, 0);
    if (on === null) return null;
    let out = `${typeof trait === 'string' ? trait : idOf(trait.n)} ${on}`;
    if (!args) return out;
    const open: Ty[] = [];
    for (const a of args) {
      const s = this.shallow(a);
      if (s.k === 'var' && !s.lit) {
        if (!open.includes(s)) open.push(s);
        out += ` ?${open.indexOf(s)}`;
        continue;
      }
      const at = this.spell(s, 0);
      if (at === null) return null;
      out += `, ${at}`;
    }
    return out;
  }

  private spell(t: Ty, depth: number): string | null {
    if (depth > 24) return null;
    while (t.k === 'var') { if (!t.to) return null; t = t.to; }
    const list = (tys: readonly Ty[]): string | null => {
      let out = '';
      for (const x of tys) {
        const s = this.spell(x, depth + 1);
        if (s === null) return null;
        out += `${s},`;
      }
      return out;
    };
    const around = (head: string, tys: readonly Ty[]): string | null => { const s = list(tys); return s === null ? null : `${head}<${s}>`; };
    switch (t.k) {
      case 'adt': return t.args.length === 0 ? idOf(t.it.n) : around(idOf(t.it.n), t.args);
      case 'ext': return around(t.path, t.args);
      case 'prim': return t.name;
      case 'never': return '!';
      case 'ref': return around(t.mut ? '&mut' : '&', [t.ty]);
      case 'ptr': case 'slice': case 'array': return around(t.k, [t.ty]);
      case 'tuple': return around('', t.tys);
      case 'param': return idOf(t.p);
      case 'fn': case 'closure': return around(t.k, [...t.params, t.ret]);
      case 'proj': return around(`${typeof t.trait === 'string' ? t.trait : idOf(t.trait.n)}::${t.name}`, [t.self, ...t.args]);
      case 'unknown': return t.holds ? null : t.outside ? 'outside' : '_';
      default: return null;
    }
  }

  /** A type with nothing open in it, free of the variables it was found by; null where there is something. */
  private settled(t: Ty, depth = 0): Ty | null {
    while (t.k === 'var') { if (!t.to) return null; t = t.to; }
    if (depth > 24) return null;
    const all = (tys: readonly Ty[]): Ty[] | null => {
      const out: Ty[] = [];
      for (const x of tys) { const s = this.settled(x, depth + 1); if (s === null) return null; out.push(s); }
      return out;
    };
    switch (t.k) {
      case 'prim': case 'never': case 'param': return t;
      case 'unknown': return t.holds ? null : t;
      case 'adt': { if (t.args.length === 0) return t; const args = all(t.args); return args && { ...t, args }; }
      case 'ext': { if (t.args.length === 0) return t; const args = all(t.args); return args && { ...t, args }; }
      case 'tuple': { const tys = all(t.tys); return tys && { k: 'tuple', tys }; }
      case 'ref': case 'ptr': case 'slice': case 'array': { const ty = this.settled(t.ty, depth + 1); return ty && { ...t, ty }; }
      case 'fn': case 'closure': { const params = all(t.params); const ret = this.settled(t.ret, depth + 1); return params && ret && { ...t, params, ret }; }
      case 'proj': { const self = this.settled(t.self, depth + 1); const args = all(t.args); return self && args && { ...t, self, args }; }
      default: return null;
    }
  }

  /** How many more answers the body being read may look for, so that no one body can hold up a whole project. */
  steps = MAX_STEPS;

  private seek(trait: Trait | string, t: Ty, args: readonly Ty[] | null, depth: number): Found | 'many' | null {
    if (--this.steps < 0) throw new RangeError('too much to infer');
    const name = traitName(trait);
    const std = typeof trait !== 'string' && trait.std;
    const met = (sure: boolean): Found => ({ impl: null, map: NO_MAP, ref: null, sure });
    if (t.k === 'unknown' || (t.k === 'var' && !t.lit)) return typeof trait !== 'string' && this.blanket(trait) ? met(false) : t.k === 'var' ? 'many' : met(false);
    if (t.k === 'never') return met(false);
    if (std && AUTO.has(name)) return met(true);
    if (t.k === 'adt' || t.k === 'ext') {
      // `where Foo<S>: Trait`: what is asked of the caller comes before the impls.
      for (const p of this.env) {
        if (p.ty.k !== t.k || !sameTrait(p.ref.trait, trait) || this.clash(p.ty, t)) continue;
        if (this.probe(() => Math.min(this.unify(p.ty, t), args ? this.unifyAll(p.ref.args, args) : 2)) === 2) {
          this.unify(p.ty, t);
          if (args) this.unifyAll(p.ref.args, args);
          return { impl: null, map: NO_MAP, ref: p.ref, sure: true };
        }
      }
    }
    if (t.k === 'param' || t.k === 'proj' || t.k === 'bounds') {
      const fits: TraitRef[] = [];
      for (const ref of this.boundsOn(t, this.env)) {
        if (sameTrait(ref.trait, trait) && (!args || this.probe(() => this.unifyAll(ref.args, args)) > 0)) fits.push(ref);
      }
      if (fits.length > 0) {
        if (args && fits.length === 1) this.unifyAll(fits[0]!.args, args);
        return { impl: null, map: NO_MAP, ref: fits[0]!, sure: true };
      }
    }
    if (std && FN_TRAITS.has(name) && (t.k === 'fn' || t.k === 'closure')) {
      const ref: TraitRef = { trait, args: [{ k: 'tuple', tys: t.params }], assoc: new Map([['Output', t.ret]]) };
      if (args?.[0]) this.unify(ref.args[0]!, args[0]);
      return { impl: null, map: NO_MAP, ref, sure: true };
    }
    if (depth >= MAX_DEPTH) { this.cuts++; return met(false); }
    const hits: Array<{ impl: Impl; sure: boolean }> = [];
    for (const impl of this.implsFor(trait, t, args?.[0])) {
      const header = this.headerOf(impl);
      if (this.clash(header.self, t)) continue;
      const fits = this.probe(() => this.meets(impl, t, args, depth) !== null ? this.lastSure : null);
      if (fits === null) continue;
      // A file that two crates hold is read once for each: one impl, not two.
      if (hits.some((h) => h.impl.n === impl.n)) continue;
      hits.push({ impl, sure: fits });
      if (hits.length > 8) break;
    }
    let pick = hits.filter((h) => h.sure);
    if (pick.length === 0) pick = hits;
    // `#[cfg(unix)] impl … #[cfg(windows)] impl …`: one or the other is there.
    if (pick.length > 1) { const on = pick.filter((h) => !h.impl.n.cfgOff); if (on.length > 0) pick = on; }
    if (pick.length > 1) {
      // An impl for the type itself before one for every type.
      const own = pick.filter((h) => { const s = this.headerOf(h.impl).self; return s.k !== 'param'; });
      if (own.length === 1) pick = own;
      // `&[T]` beside `&mut [T]`.
      if (pick.length > 1 && t.k === 'ref') {
        const same = pick.filter((h) => { const s = this.headerOf(h.impl).self; return s.k !== 'ref' || s.mut === t.mut; });
        if (same.length > 0) pick = same;
      }
    }
    if (pick.length === 1) {
      const map = this.meets(pick[0]!.impl, t, args, depth);
      if (map) { this.note(pick[0]!.impl); return { impl: pick[0]!.impl, map, ref: null, sure: pick[0]!.sure }; }
    }
    if (pick.length > 1) return 'many';
    // `#[derive(Trait)]`, by the macro that goes with the trait.
    if (!std && t.k === 'adt' && !t.it.std && this.derives(t.it, name)) return met(true);
    if (std && VALUE.has(name)) {
      if (t.k === 'adt') {
        if (!t.it.std) return this.derives(t.it, name) ? met(true) : null;
        return (name === 'Clone' || name === 'Copy') && NOT_CLONE.has(t.it.n.name) ? null : met(true);
      }
      if (t.k === 'ref' && t.mut && (name === 'Clone' || name === 'Copy')) return null;
      if (t.k === 'param' || t.k === 'proj' || t.k === 'bounds') return null;
      if (t.k === 'slice' && (name === 'Clone' || name === 'Copy')) return null;
      if (t.k === 'prim' && t.name === 'str' && (name === 'Clone' || name === 'Copy')) return null;
      return met(t.k !== 'ext');
    }
    return t.k === 'ext' && std ? met(false) : null;
  }

  /** Whether `#[derive(…)]` writes an impl of the trait for a type: by the macro of its name, or of a trait that needs it. */
  private derives(adt: Adt, name: string): boolean {
    if (adt.derived) return adt.derived.has(name);
    const all = (adt.derived = new Set<string>());
    for (const path of adt.n.derives) {
      all.add(path[path.length - 1]!);
      const def = this.project.path(adt.scope, path, false, 'type');
      if (def?.k !== 'trait' || def.it.std) continue;
      for (const ref of this.elaborate({ trait: def.it, args: [], assoc: new Map() }, { k: 'adt', it: adt, args: [] })) {
        if (typeof ref.trait !== 'string' && !ref.trait.std) all.add(traitName(ref.trait));
      }
    }
    return all.has(name);
  }

  private lastSure = true;

  /** Whether an impl is one for `t`: what its generics stand for, or null. */
  private meets(impl: Impl, t: Ty, args: readonly Ty[] | null, depth: number): Map<Param, Ty> | null {
    const header = this.headerOf(impl);
    const map = this.freshMap(this.ctxOf(impl));
    const self = this.unify(this.subst(header.self, map), t);
    if (self === 0) return null;
    let sure = self === 2;
    if (args) {
      for (let i = 0; i < Math.min(args.length, header.args.length); i++) {
        const one = this.unify(this.subst(header.args[i]!, map), args[i]!);
        if (one === 0) return null;
        if (one === 1) sure = false;
      }
    }
    for (const p of header.preds) {
      const name = traitName(p.ref.trait);
      if (AUTO.has(name)) continue;
      const on = this.subst(p.ty, map);
      const found = this.find(p.ref.trait, on, p.ref.args.map((a) => this.subst(a, map)), depth + 1);
      if (found === null) {
        // A trait of another crate may be met by an impl that crate writes, and what such a trait says a type of its has is not seen here.
        let s = this.shallow(on);
        let outside = typeof p.ref.trait === 'string';
        while (s.k === 'proj' && typeof s.trait === 'string') { s = this.shallow(s.self); outside = true; }
        if (outside && s.k !== 'param' && s.k !== 'proj') { sure = false; continue; }
        // And one of the project's by a macro, for functions of so many arguments.
        if (typeof p.ref.trait !== 'string' && !p.ref.trait.std && (s.k === 'fn' || s.k === 'closure')) { sure = false; continue; }
        return null;
      }
      if (found === 'many' || !found.sure) sure = false;
      if (found !== 'many' && p.ref.assoc) {
        for (const [assoc, want] of p.ref.assoc) {
          const have: Ty = { k: 'proj', self: on, trait: p.ref.trait, args: p.ref.args.map((a) => this.subst(a, map)), name: assoc };
          if (this.unify(have, this.subst(want, map)) === 0) return null;
        }
      }
    }
    this.lastSure = sure;
    return map;
  }

  /** Whether some impl gives a trait to every type, or every type that meets its bounds. */
  private blanket(trait: Trait): boolean {
    return this.implHeads(trait).any.some((i) => this.headerOf(i).self.k === 'param');
  }

  // Impls by the head of their type, for a file may hold thousands of one
  // trait, or of one method's name.
  private readonly traitHeads = new Map<Trait | string, { any: Impl[]; self: Heads<Impl>; both: Heads<Impl> }>();
  private readonly methodHeads = new Map<string, { inherent: Heads<Fn>; foreign: Heads<Fn>; any: Heads<Fn>; owners: Heads<Fn> }>();
  private readonly constHeads = new Map<string, Heads<{ owner: Impl | Trait; n: ConstN }>>();

  private implHeads(trait: Trait | string): { any: Impl[]; self: Heads<Impl>; both: Heads<Impl> } {
    return this.traitHeads.get(trait) ?? this.apart(() => {
      const heads = { any: [] as Impl[], self: new Heads<Impl>(), both: new Heads<Impl>() };
      this.traitHeads.set(trait, heads);
      for (const impl of this.project.implsOfTrait(trait)) {
        const header = this.headerOf(impl);
        // For a type nothing here says anything of: no reason to take it for this one.
        if (this.shallow(header.self).k === 'unknown') continue;
        const self = this.head(header.self);
        if (self === null) { heads.any.push(impl); continue; }
        heads.self.add(self, impl);
        heads.both.add(`${self}, ${header.args[0] ? this.head(header.args[0]) : null}`, impl);
      }
      return heads;
    });
  }

  /** The impls of a trait that may be for `self`, with `arg` as the trait's first argument. */
  private *implsFor(trait: Trait | string, self: Ty, arg: Ty | undefined): Generator<Impl> {
    const heads = this.implHeads(trait);
    const on = this.head(self);
    const to = on !== null && arg ? this.head(arg) : null;
    if (to === null) yield* heads.self.of(on);
    else { yield* heads.both.of(`${on}, ${to}`); yield* heads.both.of(`${on}, null`); }
    yield* heads.any;
  }

  /** The methods impl blocks give a name, by what their `self` is, and (`owners`) by the type their block is for. */
  private methodsNamed(name: string): { inherent: Heads<Fn>; foreign: Heads<Fn>; any: Heads<Fn>; owners: Heads<Fn> } {
    return this.methodHeads.get(name) ?? this.apart(() => {
      const at = { inherent: new Heads<Fn>(), foreign: new Heads<Fn>(), any: new Heads<Fn>(), owners: new Heads<Fn>() };
      this.methodHeads.set(name, at);
      for (const fn of this.project.methodsOfImpls(name)) {
        const impl = fn.owner as Impl;
        const self = this.headerOf(impl).self;
        if (this.shallow(self).k === 'unknown') continue;
        at.owners.add(this.head(self), fn);
        if (!fn.n.self) continue;
        const of = this.project.traitOf(impl);
        const head = this.head(this.sigOf(fn).self!);
        if (of === null) at.inherent.add(head, fn); else if (typeof of === 'string') at.foreign.add(head, fn);
        if (of !== null) at.any.add(this.head(self), fn);
      }
      return at;
    });
  }

  /** The methods of a name that impls of another crate's trait have, those for `on` where it is given. */
  *foreignFns(name: string, trait: string, on?: Ty): Generator<Fn> {
    for (const fn of this.methodsNamed(name).owners.of(on ? this.head(on) : null)) {
      const of = this.project.traitOf(fn.owner as Impl);
      if (typeof of === 'string' && traitName(of) === trait) yield fn;
    }
  }

  private constsNamed(name: string): Heads<{ owner: Impl | Trait; n: ConstN }> {
    return this.constHeads.get(name) ?? this.apart(() => {
      const heads = new Heads<{ owner: Impl | Trait; n: ConstN }>();
      this.constHeads.set(name, heads);
      for (const c of this.project.constsNamed(name)) heads.add(c.owner.e === 'impl' ? this.head(this.headerOf(c.owner).self) : null, c);
      return heads;
    });
  }

  /** What types that fit each other share, past any reference: null where it may be anything. */
  private head(t: Ty): string | null {
    for (let depth = 0; depth < 8; depth++) {
      const s = this.shallow(t);
      switch (s.k) {
        case 'ref': case 'ptr': t = s.ty; continue;
        case 'adt': return `adt ${s.it.n.name}`;
        case 'ext': return `ext ${traitName(s.path)}`;
        case 'prim': return s.name;
        case 'tuple': case 'slice': case 'array': case 'bounds': return s.k;
        case 'fn': case 'closure': return 'fn';
        default: return null;
      }
    }
    return null;
  }

  freshMap(ctx: Ctx): Map<Param, Ty> {
    if (ctx.params.size === 0) return new Map();
    const map = new Map<Param, Ty>();
    for (const p of ctx.params.values()) map.set(p, this.fresh());
    return map;
  }

  private projecting = 0;

  /** What `<self as trait>::name` comes to; null while that can't be said, or when it stands for itself. */
  private projected(t: Extract<Ty, { k: 'proj' }>, env: readonly Pred[]): Ty | null {
    if (this.projecting > 6) { this.cuts++; return null; }
    this.projecting++;
    try {
      const self = this.shallow(t.self, env);
      if (self.k === 'var' && !self.lit) return null;
      if (self.k === 'unknown') return self;
      if (self.k === 'param' || self.k === 'proj' || self.k === 'bounds') {
        for (const ref of this.boundsOn(self, env)) {
          const ty = sameTrait(ref.trait, t.trait) ? ref.assoc?.get(t.name) : undefined;
          if (ty && ty !== t && !(ty.k === 'proj' && this.sameRigid(ty, t))) return ty;
        }
      }
      const found = this.find(t.trait, self, t.args.length > 0 ? t.args : null);
      if (found === 'many') return null;
      if (!found) return self.k === 'param' || self.k === 'proj' || self.k === 'bounds' ? null : self.k === 'ext' ? this.fromOutside([self]) : UNKNOWN;
      if (found.ref) {
        const ty = found.ref.assoc?.get(t.name);
        return ty && !(ty.k === 'proj' && this.sameRigid(ty, t)) ? ty : self.k === 'fn' || self.k === 'closure' ? UNKNOWN : null;
      }
      if (found.impl) {
        const own = found.impl.types.get(t.name);
        if (own?.ty) return this.subst(this.lower(own.ty, this.ctxOf(found.impl)), found.map);
        const decl = typeof t.trait === 'string' ? undefined : t.trait.types.get(t.name);
        if (decl?.ty) return this.subst(this.lower(decl.ty, this.ctxOf(t.trait as Trait)), this.traitMap(t.trait as Trait, self, t.args));
        return UNKNOWN;
      }
      return self.k === 'ext' ? this.fromOutside([self]) : self.k === 'param' || self.k === 'proj' || self.k === 'bounds' ? null : UNKNOWN;
    } finally {
      this.projecting--;
    }
  }

  // ── methods ──

  /** The type, then what it derefs to, in turn. */
  *autoderef(t: Ty): Generator<Ty> {
    let at = this.shallow(t);
    for (let i = 0; i < 12; i++) {
      yield at;
      const next = this.deref(at);
      if (!next) break;
      at = this.shallow(next);
    }
    if (at.k === 'array') yield { k: 'slice', ty: at.ty };
  }

  deref(t: Ty): Ty | null {
    if (t.k === 'ref') return t.ty;
    if (t.k !== 'adt' && t.k !== 'param' && t.k !== 'bounds' && t.k !== 'proj') return null;
    const trait = this.stdTrait('ops', 'Deref');
    if (!trait) return null;
    const found = this.find(trait, t, null);
    if (!found || found === 'many' || (!found.impl && !found.ref)) return null;
    const target = this.shallow({ k: 'proj', self: t, trait, args: NO_ARGS, name: 'Target' });
    return target.k === 'proj' || target.k === 'param' ? (target.k === 'param' ? target : null) : target;
  }

  /**
   * The method `name` a call on a value of type `recv`, written in `scope`,
   * reaches: 'outside' when it is none of the project's, 'unknown' when the
   * type doesn't say.
   */
  method(recv: Ty, name: string, scope: Scope): Method | 'outside' | 'unknown' {
    const { inherent, foreign } = this.methodsNamed(name);
    const inScope = this.project.traitsInScope(scope);
    const traits = this.project.methodsOfTraits(name).filter((fn) => fn.n.self && (inScope.has(fn.owner as Trait) || fn.owner === this.around));
    let weak: Method | null = null;
    let end: Ty = UNKNOWN;
    for (const step of this.autoderef(recv)) {
      end = step;
      if (step.k === 'unknown' || (step.k === 'var' && !step.lit)) break;
      const at = step.k === 'ref' ? this.shallow(step.ty) : step;
      if (at !== step && (at.k === 'unknown' || (at.k === 'var' && !at.lit))) continue;
      if (this.stdHas(at, name)) { if (weak) break; return 'outside'; }
      for (const adj of [step, refTo(step), refTo(step, true)]) {
        const own = this.pickImplMethod(inherent, adj);
        if (own?.sure) return own;
        weak ??= own;
        const through = this.pickTraitMethod(traits, name, adj);
        if (through === 'many') return 'outside';
        if (through?.sure) return through;
        weak ??= through;
        const other = this.pickImplMethod(foreign, adj);
        if (other?.sure) return other;
        weak ??= other;
      }
    }
    weak ??= this.unseen(recv, name);
    if (weak) return weak;
    if (end.k === 'var') return 'unknown';
    // A value another crate made: only a trait of the project's that is for every type reaches it.
    if (end.k === 'unknown' && !end.outside && !end.holds) return 'unknown';
    if (end.k === 'fn' || end.k === 'closure') {
      // A function has hardly a method of its own: `handler.layer(l)` is a trait's, by an impl that a macro writes.
      const own = this.project.hasStdMethod(name) ? [] : traits.filter((fn) => !(fn.owner as Trait).std);
      const trait = own[0]?.owner as Trait | undefined;
      return trait && own.every((fn) => fn.n === own[0]!.n) ? { fn: own[0]!, map: this.traitMap(trait, end, NO_ARGS), self: end, trait, args: NO_ARGS, sure: false } : 'outside';
    }
    if (end.k !== 'unknown' && end.k !== 'ext') return 'outside';
    // It was handed a type of the project's: a guard or a wrapper of another
    // crate leads to that type's own methods.
    for (const held of this.fromOutside([end]).holds ?? NO_ARGS) {
      const m = this.method(held, name, scope);
      if (typeof m !== 'string' && !m.fn.std && typeof m.trait !== 'string' && !this.forOutside(m.fn)) return { ...m, sure: false };
    }
    return this.extension(traits, name, end) ?? 'outside';
  }

  /**
   * The method a trait of the project's in scope adds to another crate's
   * types, on a value of one: where only one function could be meant, and no
   * method of the standard library has the name too.
   */
  private extension(traits: readonly Fn[], name: string, on: Ty): Method | null {
    let found: Fn | null = null;
    for (const fn of traits) {
      const trait = fn.owner as Trait;
      if (trait.std) return null;
      for (const impl of this.project.implsOfTrait(trait)) {
        const self = this.headerOf(impl).self;
        if ((self.k !== 'ext' && self.k !== 'param') || this.clash(self, on)) continue;
        const own = impl.fns.get(name) ?? fn;
        if (this.ownFirst(own)) return null;
        if (found && found.n !== own.n) return null;
        found = own;
      }
    }
    if (!found || this.project.hasStdMethod(name)) return null;
    const owner = found.owner!;
    return owner.e === 'impl'
      ? { fn: found, map: this.freshMap(this.ctxOf(owner)), self: null, trait: null, args: NO_ARGS, sure: false }
      : { fn: found, map: this.traitMap(owner, on, NO_ARGS), self: on, trait: owner, args: NO_ARGS, sure: false };
  }

  /**
   * Whether an impl's method for a type of another crate shows that the type
   * has one of that name itself, which a call reaches first:
   * `impl Listener for TcpListener { fn local_addr(&self) { Self::local_addr(self) } }`.
   */
  private ownFirst(fn: Fn): boolean {
    if (fn.owner?.e !== 'impl' || fn.std) return false;
    const self = this.headerOf(fn.owner).self;
    return this.isOutside(self) && (this.stdHas(self, fn.n.name) || ((self.k === 'ext' || self.k === 'adt') && this.project.handsOn(fn)));
  }

  /** Whether a type is std's or another crate's, which may have more functions and impls than are seen here. */
  isOutside(t: Ty): boolean {
    return t.k === 'ext' || (t.k === 'adt' && t.it.std === true) || t.k === 'prim' || t.k === 'slice' || t.k === 'array' || t.k === 'tuple';
  }

  /** Whether std gives a type a function of the name itself, beside those it declares here. */
  private stdHas(t: Ty, name: string): boolean {
    if (t.k === 'slice') return STD_OTHER.get('[T]')!.has(name);
    if (t.k === 'adt') {
      if (!t.it.std) return false;
      const type = t.it.n.name;
      return STD_OTHER.get(/^Atomic[IU]/.test(type) ? 'atomic' : type)?.has(name) === true;
    }
    if (t.k !== 'prim' && !(t.k === 'var' && t.lit)) return false;
    const of = t.k === 'var' ? (t.lit === 'int' ? 'integer' : 'float') : INTS.test(t.name) ? 'integer' : FLOATS.test(t.name) ? 'float' : t.name;
    return STD_OTHER.get(of)?.has(name) === true || (of === 'integer' && RUST_INTEGER_FAMILIES.test(name));
  }

  /**
   * A method an impl of the project's gives the type by a trait nothing seen
   * here brings in scope: by what a macro writes, say. And for `dyn Trait` of
   * another crate, the one impl the project has.
   */
  private unseen(recv: Ty, name: string): Method | null {
    for (const step of this.autoderef(recv)) {
      const dyn = step.k === 'bounds' && step.dyn ? step.refs.map((r) => r.trait).filter((t) => typeof t === 'string') : [];
      if (step.k !== 'adt' && dyn.length === 0) continue;
      let only: Method | null = null;
      for (const fn of this.methodsNamed(name).any.of(step.k === 'adt' ? this.head(step) : null)) {
        const impl = fn.owner as Impl;
        const of = this.project.traitOf(impl);
        if (!fn.n.self || of === null || fn.std || this.ownFirst(fn)) continue;
        if (step.k === 'adt' ? step.it.std || this.clash(this.headerOf(impl).self, step) || this.headerOf(impl).self.k !== 'adt' : typeof of !== 'string' || !dyn.some((d) => traitName(d) === traitName(of))) continue;
        if (only && only.fn.n !== fn.n) return null;
        only ??= { fn, map: this.freshMap(this.ctxOf(impl)), self: null, trait: null, args: NO_ARGS, sure: false };
      }
      if (only) return only;
    }
    return null;
  }

  /** Whether a function is part of an impl of another crate's trait. */
  private forOutside(fn: Fn): boolean {
    const of = fn.owner?.e === 'impl' ? this.project.traitOf(fn.owner) : null;
    return of !== null && (typeof of === 'string' || of.std);
  }

  /**
   * The type of a value another crate made from these: outside the project,
   * save for the types of the project it was told of; unknown when what it
   * was told is.
   */
  fromOutside(from: readonly Ty[]): Extract<Ty, { k: 'unknown' }> {
    const holds: Ty[] = [];
    let blind = false;
    const go = (x: Ty, depth: number): void => {
      if (x.k === 'var' && !x.to) { if (!x.lit && holds.length < 6) holds.push(x); return; }
      const t = this.shallow(x);
      if (depth > 6 || holds.length >= 6) return;
      switch (t.k) {
        case 'adt': if (t.it.std) for (const a of t.args) go(a, depth + 1); else if (!holds.some((h) => h.k === 'adt' && h.it === t.it)) holds.push(t); return;
        case 'ext': for (const a of t.args) go(a, depth + 1); return;
        case 'ref': case 'ptr': case 'slice': case 'array': go(t.ty, depth + 1); return;
        case 'tuple': for (const a of t.tys) go(a, depth + 1); return;
        case 'fn': case 'closure': go(t.ret, depth + 1); return;
        case 'bounds': {
          const own = t.refs.some((r) => typeof r.trait !== 'string' && !r.trait.std);
          if (own) holds.push(t); else for (const r of t.refs) for (const a of [...r.args, ...(r.assoc?.values() ?? [])]) go(a, depth + 1);
          return;
        }
        case 'param': case 'proj': holds.push(t); return;
        case 'unknown': if (t.holds) for (const h of t.holds) { if (holds.length < 6 && !holds.includes(h)) holds.push(h); } else if (!t.outside) blind = true; return;
        default:
      }
    };
    for (const t of from) go(t, 0);
    return blind ? UNKNOWN : holds.length > 0 ? { k: 'unknown', outside: false, holds } : OUTSIDE;
  }

  private pickImplMethod(heads: Heads<Fn>, adj: Ty): Method | null {
    let weak: Method | null = null;
    const peeled = adj.k === 'ref' ? this.shallow(adj.ty) : adj;
    for (const fn of heads.of(this.head(adj))) {
      const impl = fn.owner as Impl;
      const header = this.headerOf(impl);
      const sig = this.sigOf(fn);
      // `self` by value, or a reference to it; `Self` may be one itself (`impl Trait for &mut Foo`).
      const byRef = sig.self !== header.self && sig.self!.k === 'ref' && sig.self!.ty === header.self;
      if ((byRef || sig.self === header.self) && this.clash(header.self, byRef ? peeled : adj)) continue;
      if (byRef && adj.k !== 'ref') continue;
      const fits = this.probe(() => this.unify(this.subst(sig.self!, this.freshMap(this.ctxOf(impl))), adj));
      if (fits === 0) continue;
      const sure = fits === 2;
      if (!sure && weak) continue;
      // `impl Router<()>` beside `impl<S> Router<S>`: with both for the type, the methods' names tell them apart.
      const map = this.freshMap(this.ctxOf(impl));
      if (sure) {
        this.unify(this.subst(sig.self!, map), adj);
        return { fn, map, self: null, trait: null, args: NO_ARGS, sure };
      }
      weak = { fn, map, self: null, trait: null, args: NO_ARGS, sure };
    }
    return weak;
  }

  /** What `Self` is for a method with this kind of `self` called on `adj`, or null. */
  private selfFor(fn: Fn, adj: Ty): Ty | null {
    const self = this.sigOf(fn).self!;
    const of = this.ctxOf(fn).self!;
    if (self === of) return adj;
    if (self.k === 'ref' && self.ty === of) return adj.k === 'ref' ? adj.ty : null;
    const v = this.fresh();
    const p = of.k === 'param' ? of.p : null;
    return p && this.unify(this.subst(self, new Map([[p, v]])), adj) > 0 ? v : null;
  }

  /** 'many': two bounds both have it, and the call would have to say which. */
  private pickTraitMethod(traits: readonly Fn[], name: string, adj: Ty): Method | 'many' | null {
    let weak: Method | null = null;
    // By a bound: no matter what is in scope.
    const inner = this.shallow(adj.k === 'ref' ? adj.ty : adj);
    // `self: Arc<Self>`, on an `Arc<dyn Trait>`.
    let held = inner;
    while (held.k === 'ref' || (held.k === 'adt' && held.it.std && HOLDERS.has(held.it.n.name) && held.args[0])) held = this.shallow(held.k === 'ref' ? held.ty : held.args[0]!);
    for (const t of new Set([adj, inner, held])) {
      if (t.k !== 'param' && t.k !== 'bounds' && t.k !== 'proj') continue;
      let bound: Method | null = null;
      for (const ref of this.boundsOn(t, this.env)) {
        const fn = typeof ref.trait === 'string' ? undefined : ref.trait.fns.get(name);
        if (typeof ref.trait === 'string' || !fn?.n.self) continue;
        const self = this.selfFor(fn, adj);
        if (!self || this.shallow(self) !== t) continue;
        if (bound && bound.fn.n !== fn.n) return 'many';
        bound ??= { fn, map: this.traitMap(ref.trait, t, ref.args), self: t, trait: ref.trait, args: ref.args, sure: true };
      }
      if (bound) return bound;
    }
    for (const fn of traits) {
      const trait = fn.owner as Trait;
      const self = this.selfFor(fn, adj);
      if (!self) continue;
      const args = trait.n.generics.params.map(() => this.fresh());
      const found = this.find(trait, self, args);
      if (!found) continue;
      const sure = found !== 'many' ? found.sure : this.shallow(self).k !== 'var';
      if (!sure && weak) continue;
      const method: Method = { fn, map: this.traitMap(trait, self, args), self, trait, args, sure };
      // The impl's own, when it has one: its signature says more.
      if (found !== 'many' && found.impl) {
        this.header(found, args);
        const own = found.impl.fns.get(name);
        if (own) { method.fn = own; method.map = found.map; }
        if (own && this.ownFirst(own)) continue;
      }
      if (sure) return method;
      weak = method;
    }
    return weak;
  }

  private header(found: Found, args: readonly Ty[]): void {
    this.headerOf(found.impl!).args.forEach((a, i) => { if (args[i]) this.unify(this.subst(a, found.map), args[i]!); });
  }

  /** The function that runs for a trait's `fn` asked of `self`: the impl's own where there is one. */
  implFn(fn: Fn, self: Ty, args: readonly Ty[]): { fn: Fn; sure: boolean } | 'many' {
    const trait = fn.owner as Trait;
    const t = this.shallow(self);
    if (t.k === 'unknown' || (t.k === 'var' && !t.lit)) return { fn, sure: false };
    const found = this.find(trait, t, args.length > 0 ? args : null);
    if (found === 'many') return 'many';
    if (!found) return { fn, sure: false };
    return { fn: found.impl?.fns.get(fn.n.name) ?? fn, sure: found.sure };
  }

  /**
   * Of several impls a value of unknown type could be for, the one that takes
   * a type of the crate the value came from, where there is just one.
   */
  likely(fn: Fn, self: Ty, arg: Ty | undefined): Fn | null {
    const from = arg && this.crateOf(arg);
    if (!from) return null;
    let only: Fn | null = null;
    for (const impl of this.implsFor(fn.owner as Trait, this.shallow(self), undefined)) {
      const header = this.headerOf(impl);
      const own = impl.fns.get(fn.n.name);
      const takes = header.args[0];
      if (!own || impl.std || impl.n.cfgOff || takes?.k !== 'ext' || this.crateOf(takes) !== from || this.clash(header.self, this.shallow(self))) continue;
      if (only && only.n !== own.n) return null;
      only = own;
    }
    return only;
  }

  /** The crate a value came from, where its type is that crate's or one that only it knows. */
  crateOf(t: Ty): string | undefined {
    let s = this.shallow(t);
    while (s.k === 'ref') s = this.shallow(s.ty);
    return s.k === 'ext' ? s.path.slice(0, s.path.indexOf('::')) : s.k === 'unknown' ? s.crate : undefined;
  }

  /** The function or constant `T::name` is. */
  assoc(t: Ty, name: string, scope: Scope): Method | { ty: Ty } | 'outside' | 'unknown' {
    const s = this.shallow(t);
    if (s.k === 'unknown') return s.outside || s.holds ? 'outside' : 'unknown';
    let weak: Method | null = null;
    const foreign: Fn[] = [];
    if (s.k !== 'param' && s.k !== 'proj' && !(s.k === 'var' && !s.lit)) {
      for (const fn of this.methodsNamed(name).owners.of(this.head(s))) {
        const impl = fn.owner as Impl;
        const of = this.project.traitOf(impl);
        if (of !== null) { if (typeof of === 'string') foreign.push(fn); continue; }
        const own = this.assocOf(impl, fn, s);
        if (own?.sure) return own;
        weak ??= own;
      }
      if (weak) return weak;
    }
    if (s.k === 'param' || s.k === 'proj' || s.k === 'bounds') {
      let outside = false;
      let bound: Method | null = null;
      for (const ref of this.boundsOn(s, this.env)) {
        if (typeof ref.trait === 'string') { outside = true; continue; }
        const fn = ref.trait.fns.get(name);
        if (!fn) continue;
        if (bound && bound.fn.n !== fn.n) return 'outside';
        bound ??= { fn, map: this.traitMap(ref.trait, s, ref.args), self: s, trait: ref.trait, args: ref.args, sure: true };
      }
      if (bound) return bound;
      if (outside && !this.project.methodsOfTraits(name).some((fn) => !fn.std)) return 'outside';
    }
    if (this.stdHas(s, name)) return 'outside';
    const inScope = this.project.traitsInScope(scope);
    for (const fn of this.project.methodsOfTraits(name)) {
      const trait = fn.owner as Trait;
      if (!inScope.has(trait) && trait !== this.around) continue;
      const args = trait.n.generics.params.map(() => this.fresh());
      // `Bytes::from`: the crate that has the type has impls of its own for it.
      const open = trait.std && args.length > 0 && this.isOutside(s);
      const found = open ? this.probe(() => this.find(trait, s, args)) : this.find(trait, s, args);
      if (!found) continue;
      const sure = found === 'many' || found.sure;
      const method: Method = { fn, map: this.traitMap(trait, s, args), self: s, trait, args, sure, open };
      if (!open && found !== 'many' && found.impl) {
        this.header(found, args);
        const own = found.impl.fns.get(name);
        if (own && this.ownFirst(own)) continue;
        if (own) { method.fn = own; method.map = found.map; }
      }
      if (sure) return method;
      weak ??= method;
    }
    for (const fn of foreign) {
      if (this.ownFirst(fn)) continue;
      const own = this.assocOf(fn.owner as Impl, fn, s);
      // Another crate's trait may have impls of that crate's for the type too.
      if (own && this.isOutside(s) && this.headerOf(fn.owner as Impl).args.length > 0) own.sure = false;
      if (own?.sure) return own;
      weak ??= own;
    }
    if (weak) return weak;
    for (const { owner, n } of this.constsNamed(name).of(this.head(s))) {
      if (owner.e === 'impl') {
        const map = this.freshMap(this.ctxOf(owner));
        const self = this.subst(this.headerOf(owner).self, map);
        if (this.probe(() => this.unify(self, s)) > 0) { this.unify(self, s); return { ty: this.subst(this.lower(n.ty, this.ctxOf(owner)), map) }; }
      } else if (this.find(owner, s, null)) return { ty: this.subst(this.lower(n.ty, this.ctxOf(owner)), this.traitMap(owner, s, NO_ARGS)) };
    }
    if (s.k === 'var') return 'unknown';
    return 'outside';
  }

  private assocOf(impl: Impl, fn: Fn, s: Ty): Method | null {
    const header = this.headerOf(impl);
    if (this.clash(header.self, s)) return null;
    const map = this.freshMap(this.ctxOf(impl));
    const self = this.subst(header.self, map);
    const fits = this.probe(() => this.unify(self, s));
    if (fits === 0) return null;
    this.unify(self, s);
    return { fn, map, self: null, trait: null, args: NO_ARGS, sure: fits === 2 };
  }
}
