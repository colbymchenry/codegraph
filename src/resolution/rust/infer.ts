/**
 * The types of the values in a Rust function, followed from its parameters
 * through every statement, and with them the function each call reaches.
 *
 * It goes through a body once, in the order it is written, as the compiler
 * does: what a later use says of an earlier value is filled in through type
 * variables, a closure is read once the other arguments of its call have said
 * what it is handed, and which impl of a trait a call reaches is asked again at
 * the end, when all is known.
 */
import { RUST_EXPRESSION_MACROS, RUST_QUOTING_MACROS } from '../../extraction/languages/rust-macro-calls';
import type { Body, Def, Fn, Scope, Trait, Impl } from './project';
import type { Block, ClosureN, Expr, Pat, PathN, Stmt, TyN } from './syntax';
import { parseRustStatements } from './syntax';
import { MAX_STEPS, NEVER, OUTSIDE, prim, refTo, sameAdt, traitName, UNIT, UNKNOWN, type Ctx, type Method, type Param, type Pred, type RustTypes, type TraitRef, type Ty } from './types';

/**
 * What a call reaches. `fn`: this function of the project; null, one from
 * outside it, or a local value; undefined, not told.
 */
export interface CallTarget {
  name: string;
  fn: Fn | null | undefined;
  /** The type of the value or of the path the function was found through is known, and so is the impl. */
  sure: boolean;
  /** `value`: no call, a function named by a path. */
  how: 'method' | 'path' | 'name' | 'value';
  /** A tuple struct's or a variant's constructor, which is no function. */
  ctor?: boolean;
  /** The files of the declarations that say what it is called on. */
  from?: ReadonlySet<string>;
}

/** The calls of a body, by the offset their expression starts at, the innermost first. */
export type BodyCalls = Map<number, CallTarget[]>;

interface Obligation { ty: Ty; ref: TraitRef; depth: number }
interface Late { target: CallTarget; fn: Fn; self: Ty; args: Ty[]; open?: boolean }
interface Frame { ret: Ty; breaks: Array<{ label?: string; ty: Ty }> }

const COMPARISONS = new Set(['==', '!=', '<', '>', '<=', '>=', '&&', '||']);
const OPERATOR_TRAITS: Record<string, string> = { '+': 'Add', '-': 'Sub', '*': 'Mul', '/': 'Div', '%': 'Rem', '&': 'BitAnd', '|': 'BitOr', '^': 'BitXor', '<<': 'Shl', '>>': 'Shr' };
/** The macros whose result is known below: one of these names is the project's only in the file that declares it. */
const STD_MACROS = new Set(['vec', 'format', 'format_args', 'print', 'println', 'eprint', 'eprintln', 'assert', 'assert_eq', 'assert_ne', 'debug_assert', 'debug_assert_eq',
  'debug_assert_ne', 'panic', 'todo', 'unimplemented', 'unreachable', 'matches', 'write', 'writeln', 'dbg', 'concat', 'stringify', 'env', 'line', 'cfg']);
/** Other crates' macros that take plain code in braces. */
const CODE_IN_BRACES = new Set(['select']);
const MAX_EXPANDING = 12;
const MAX_EXPANSIONS = 400;
const FN_TRAITS = /^(?:Async)?Fn(?:Once|Mut)?$/;

/** Whether a type is another crate's, or a value of one. */
const foreign = (t: Ty): boolean => t.k === 'ext' || (t.k === 'unknown' && (t.outside || t.holds !== undefined));

/** A function of another crate, of which nothing more is known. */
const OUTSIDE_FN = { fn: { std: true }, sure: true } as unknown as Method;

export class Inference {
  readonly calls: BodyCalls = new Map();
  /** The arguments of macros that may have a syntax of their own: what wasn't read there as a call is none. */
  readonly opaque: Array<[number, number]> = [];
  private locals: Array<Map<string, Ty>> = [];
  private pending: Obligation[] = [];
  private late: Late[] = [];
  /** Calls of `self`'s in an impl for another crate's type, to a function of the name of the one being read. */
  private again: CallTarget[] = [];
  private frames: Frame[] = [];
  private scope: Scope;
  private ctx: Ctx;
  private readonly fresh = (): Ty => this.t.fresh();

  /** The blocks that declare items, by the locals of each. */
  private readonly blockOf = new WeakMap<Map<string, Ty>, Scope>();
  /** The text being read, the file's or what a macro wrote, and where in the file a place in it is (-1: nowhere). */
  private source: { text: string; origin(at: number): number };
  private expansions = 0;

  constructor(private readonly t: RustTypes, private readonly body: Body, private readonly blocks: Map<number, Scope>, text: string) {
    this.source = { text, origin: (at) => at };
    this.scope = body.scope;
    this.ctx = body.fn ? t.ctxOf(body.fn) : body.owner ? t.ctxOf(body.owner)
      : { up: null, scope: body.scope, generics: { params: [], where: [] }, params: new Map(), self: null, trait: null, impl: null, preds: [] };
  }

  run(block: Expr): void {
    const { t } = this;
    const before = t.env;
    t.steps = MAX_STEPS + this.body.to - this.body.from;
    const trait = this.body.owner?.e === 'impl' ? t.project.traitOf(this.body.owner) : this.body.owner;
    t.around = trait && typeof trait !== 'string' ? trait : null;
    t.env = this.body.fn ? t.envOf(this.body.fn) : t.predsOf(this.ctx);
    t.reads = new Set();
    try {
      this.locals.push(new Map());
      let ret: Ty = UNKNOWN;
      const fn = this.body.fn;
      if (fn) {
        const sig = t.sigOf(fn);
        if (sig.self) this.locals[0]!.set('self', sig.self);
        fn.n.params.forEach((p, i) => this.bind(p.pat, sig.params[i]!, false));
        ret = fn.n.ret ? t.lower(fn.n.ret, this.ctx) : UNIT;
      } else if (this.body.value) ret = t.lower(this.body.value.n.ty, this.ctx);
      this.frames.push({ ret, breaks: [] });
      this.coerce(this.expr(block, ret), ret);
      this.settle();
      for (const l of this.late) {
        l.target.from = t.reads;
        const told = !l.open || l.args.every((a) => { const s = t.shallow(a); return s.k !== 'unknown' && (s.k !== 'var' || s.lit); });
        const found = t.implFn(l.fn, l.self, l.args);
        if (found === 'many') {
          // Several impls it could be: none of them is told.
          l.target.fn = t.likely(l.fn, l.self, l.args[0]);
          l.target.sure = false;
        } else { l.target.fn = this.ours(found.fn); l.target.sure = found.sure && told; }
      }
      // To itself, or to a function of its name that the other crate gives the type.
      for (const c of this.again) if (c.fn && c.fn.n === fn?.n) c.sure = false;
    } finally {
      t.env = before;
      t.around = null;
    }
  }

  private kept: ReadonlySet<string> = new Set();

  /** The files read so far. */
  private readSoFar(): ReadonlySet<string> {
    const { reads } = this.t;
    if (reads.size !== this.kept.size) this.kept = new Set(reads);
    return this.kept;
  }

  private ours(fn: Fn): Fn | null {
    return fn.std ? null : fn;
  }

  private record(at: number, target: CallTarget): CallTarget {
    const { fn, owner } = this.body;
    if (fn && owner?.e === 'impl' && target.name === fn.n.name && this.t.headerOf(owner).self.k === 'ext') this.again.push(target);
    at = this.source.origin(at);
    if (at < 0) return target;
    const list = this.calls.get(at);
    if (list) list.push(target); else this.calls.set(at, [target]);
    return target;
  }

  /** Scope and written types at the block being read. */
  private lower(ty: TyN): Ty {
    const { ctx, scope } = this;
    if (ctx.scope === scope) return this.t.lower(ty, ctx, this.fresh);
    return this.t.lower(ty, { ...ctx, scope, up: ctx, params: new Map(), generics: { params: [], where: [] } }, this.fresh);
  }

  private here(): Ctx {
    const { ctx, scope } = this;
    return ctx.scope === scope ? ctx : { ...ctx, scope, up: ctx, params: new Map(), generics: { params: [], where: [] } };
  }

  // ── locals and patterns ──

  private local(name: string): Ty | null {
    for (let i = this.locals.length - 1; i >= 0; i--) {
      const ty = this.locals[i]!.get(name);
      if (ty) return ty;
      // `use other::take; take()` in a block: nearer than a local from around it.
      const block = this.blockOf.get(this.locals[i]!);
      if (block && this.t.project.declares(block, name)) return null;
    }
    return null;
  }

  private within<R>(f: () => R): R {
    this.locals.push(new Map());
    try {
      return f();
    } finally {
      this.locals.pop();
    }
  }

  /** Bind a pattern's names against a type. `byRef`: through a reference, so what it binds is one. */
  private bind(p: Pat, ty: Ty, byRef: boolean): void {
    const { t } = this;
    if (p.k === 'wild' || p.k === 'rest') return;
    if (p.k === 'or') {
      for (const q of p.pats) this.bind(q, ty, byRef);
      return;
    }
    if (p.k === 'bind') {
      if (!p.sub && !p.byRef && /^[A-Z]/.test(p.name)) {
        // A constant, a unit struct or a variant brought in by name.
        const def = t.project.lookup(this.scope, p.name, 'value') ?? t.project.lookup(this.scope, p.name, 'type');
        if (def && (def.k === 'const' || def.k === 'adt' || def.k === 'variant' || def.k === 'ext')) {
          this.patternType(def, null, ty);
          return;
        }
      }
      this.locals[this.locals.length - 1]!.set(p.name, byRef || p.byRef ? refTo(ty) : ty);
      if (p.sub) this.bind(p.sub, ty, byRef);
      return;
    }
    if (p.k === 'ref') {
      const s = t.shallow(ty);
      this.bind(p.pat, s.k === 'ref' ? s.ty : byRef ? ty : s.k === 'var' ? this.pointee(s) : s, s.k === 'ref' ? false : false);
      return;
    }
    if (p.k === 'lit') {
      if (p.e) { const lit = this.expr(p.e, null); const s = t.shallow(ty); if (s.k === 'var') t.unify(s, lit); }
      return;
    }
    // The rest look through references.
    let s = t.shallow(ty);
    while (s.k === 'ref') { s = t.shallow(s.ty); byRef = true; }
    if (p.k === 'tuple') {
      if (s.k === 'var') {
        const rest = p.pats.findIndex((q) => q.k === 'rest');
        if (rest < 0) { const made: Ty = { k: 'tuple', tys: p.pats.map(() => t.fresh()) }; t.unify(s, made); s = made; }
      }
      const tys = s.k === 'tuple' ? s.tys : null;
      this.bindList(p.pats, tys ? (i) => tys[i] ?? UNKNOWN : () => this.part(s), tys ? tys.length : null, byRef);
      return;
    }
    if (p.k === 'slice') {
      let of: Ty = s.k === 'slice' || s.k === 'array' ? s.ty : this.part(s);
      if (t.isStd(s, 'Vec')) of = s.args[0]!;
      for (const q of p.pats) {
        if (q.k === 'bind' && q.sub?.k === 'rest') this.locals[this.locals.length - 1]!.set(q.name, refTo({ k: 'slice', ty: of }));
        else this.bind(q, of, byRef);
      }
      return;
    }
    // A path: a struct, a variant, a constant.
    const names = p.path.segs.map((g) => g.name);
    const def = p.path.self ? null : this.pathDef(p.path, 'value') ?? this.pathDef(p.path, 'type');
    let variant: string | null = null;
    let of: Ty | null = null;
    if (names[0] === 'Self' && !p.path.self) {
      const self = this.selfTy();
      if (self?.k === 'adt') { of = self; if (names.length > 1) variant = names[names.length - 1]!; }
    } else if (def) {
      if (def.k === 'variant') variant = def.v.name;
      of = this.patternType(def, p.path, s);
      if (of?.k === 'adt' && def.k === 'alias' && of.it.n.kind === 'enum') variant = names[names.length - 1]!;
    } else if (names.length > 1) {
      // `Alias::Variant`.
      const owner = this.t.lower({ k: 'path', path: { ...p.path, segs: p.path.segs.slice(0, -1) } }, this.here(), this.fresh);
      const o = t.shallow(owner);
      if (o.k === 'adt' && o.it.n.kind === 'enum') { of = o; variant = names[names.length - 1]!; }
    }
    const got = of ? t.shallow(of) : null;
    if (got?.k === 'adt') {
      if (s.k === 'unknown' && (s.holds || s.outside)) {
        for (const h of s.holds ?? []) if (t.unify(got, h) === 2) break;
        // What `Ok(x)` takes out of it is as much from outside.
        for (const a of got.args) { const v = t.shallow(a); if (v.k === 'var') t.unify(v, s); }
      } else t.unify(got, s);
      if (p.k === 'path') return;
      const fields = t.fieldsOf(got, got.it.n.kind === 'enum' ? variant : null);
      if (p.k === 'ts') this.bindList(p.pats, (i) => fields[i]?.ty ?? UNKNOWN, fields.length, byRef);
      else for (const f of p.fields) this.bind(f.pat, fields.find((x) => x.name === f.name)?.ty ?? UNKNOWN, byRef);
      return;
    }
    const inner = def?.k === 'ext' || got?.k === 'ext' || foreign(s) ? this.fromOutside([s]) : UNKNOWN;
    if (p.k === 'ts') for (const q of p.pats) this.bind(q, inner, byRef);
    else if (p.k === 'struct') for (const f of p.fields) this.bind(f.pat, inner, byRef);
  }

  private pointee(v: Ty): Ty {
    const inner = this.t.fresh();
    this.t.unify(v, refTo(inner));
    return inner;
  }

  /** What a part of an unread value is. */
  private part(s: Ty): Ty {
    return foreign(s) ? this.fromOutside([s]) : UNKNOWN;
  }

  private bindList(pats: readonly Pat[], at: (i: number) => Ty, count: number | null, byRef: boolean): void {
    const rest = pats.findIndex((q) => q.k === 'rest');
    pats.forEach((q, i) => {
      if (q.k === 'rest') return;
      this.bind(q, rest >= 0 && i > rest ? (count === null ? UNKNOWN : at(count - (pats.length - i))) : at(i), byRef);
    });
  }

  private patternType(def: Def, path: PathN | null, against: Ty): Ty | null {
    if (def.k === 'const') return null;
    const segs = path?.segs ?? [{ name: '' }];
    const ty = this.t.defType(def, segs, this.here(), this.fresh);
    if (ty) this.t.unify(ty, against);
    return ty;
  }

  private selfTy(): Ty | null {
    for (let c: Ctx | null = this.ctx; c; c = c.up) if (c.self) return c.self;
    return null;
  }

  private pathDef(path: PathN, ns: 'type' | 'value'): Def | null {
    if (path.self) return null;
    return this.t.project.path(this.scope, path.segs.map((s) => s.name), path.global === true, ns);
  }

  // ── fitting types ──

  /** What a value from another crate can be, given what that crate was told. */
  private fromOutside(from: readonly Ty[]): Ty {
    const out = this.t.fromOutside(from);
    const crate = from[0] && this.t.crateOf(from[0]);
    return crate && (out.outside || out.holds) ? { ...out, crate } : out;
  }

  private coerce(from: Ty, to: Ty): void {
    const { t } = this;
    const a = t.shallow(from);
    const b = t.shallow(to);
    if (a.k === 'never' || a.k === 'unknown' || b.k === 'unknown') return;
    if (t.probe(() => t.unify(a, b)) > 0) { t.unify(a, b); return; }
    if (b.k === 'ref' && a.k === 'ref') {
      const want = t.shallow(b.ty);
      for (const step of t.autoderef(a.ty)) {
        if (t.probe(() => t.unify(step, want)) > 0) { t.unify(step, want); return; }
      }
      return;
    }
    // `Box<Vec<T>>` to `Box<[T]>`, `Box<Impl>` to `Box<dyn Trait>`.
    if (a.k === 'adt' && b.k === 'adt' && sameAdt(a.it, b.it)) a.args.forEach((x, i) => { if (b.args[i]) this.coerce(x, b.args[i]!); });
  }

  private owe(preds: readonly Pred[], map: ReadonlyMap<Param, Ty>): void {
    for (const p of preds) {
      const name = traitName(p.ref.trait);
      if (name === 'Sized' || name === 'Send' || name === 'Sync') continue;
      const ref = this.t.substRef(p.ref, map);
      // A bound that says nothing of another type has nothing to give.
      if (!ref.assoc && ref.args.length === 0) continue;
      this.pending.push({ ty: this.t.subst(p.ty, map), ref, depth: 0 });
    }
  }

  /** Take from each bound in hand what it says, for as long as one says something new. */
  private settle(): void {
    for (let round = 0; round < 8 && this.pending.length > 0; round++) {
      const list = this.pending;
      this.pending = [];
      let moved = false;
      for (const o of list) {
        if (this.meet(o)) moved = true;
        else if (this.pending.length < 400) this.pending.push(o);
      }
      if (!moved) return;
    }
  }

  private meet(o: Obligation): boolean {
    const { t } = this;
    const ty = t.shallow(o.ty);
    if (ty.k === 'var' && !ty.lit) return false;
    if (ty.k === 'unknown') {
      // What a closure or a collection of unknown kind gives is unknown too.
      if (o.ref.assoc) for (const want of o.ref.assoc.values()) { const w = t.shallow(want); if (w.k === 'var') t.unify(w, ty); }
      return true;
    }
    const found = t.find(o.ref.trait, ty, o.ref.args.length > 0 ? o.ref.args : null);
    if (found === 'many') return false;
    if (!found) return true;
    if (o.ref.assoc) {
      for (const [name, want] of o.ref.assoc) {
        const have: Ty = found.ref?.assoc?.get(name) ?? { k: 'proj', self: ty, trait: o.ref.trait, args: o.ref.args, name };
        this.coerce(have, want);
      }
    }
    if (found.impl && o.depth < 4) {
      for (const p of t.headerOf(found.impl).preds) {
        const ref = t.substRef(p.ref, found.map);
        if (ref.assoc || ref.args.length > 0) this.pending.push({ ty: t.subst(p.ty, found.map), ref, depth: o.depth + 1 });
      }
    }
    return true;
  }

  // ── blocks ──

  private block(b: Block, want: Ty | null): Ty {
    const outer = this.scope;
    const own = b.s < 0 ? undefined : this.blocks.get(this.source.origin(b.s));
    if (own) this.scope = own;
    const inner = (): Ty => this.within(() => {
      if (own) this.blockOf.set(this.locals[this.locals.length - 1]!, own);
      let ends = false;
      for (const s of b.stmts) if (this.stmt(s)) ends = true;
      if (b.tail) return this.expr(b.tail, want);
      return ends ? NEVER : UNIT;
    });
    try {
      if (b.flavor === 'async') {
        const ret = this.t.fresh();
        const expected = want ? this.awaited(want, true) : null;
        if (expected) this.t.unify(ret, expected);
        this.frames.push({ ret, breaks: [] });
        try {
          const got = inner();
          this.coerce(got, ret);
        } finally {
          this.frames.pop();
        }
        return this.t.future(ret);
      }
      if (b.label) {
        const at = { label: b.label, ty: want ?? this.t.fresh() };
        this.frames[this.frames.length - 1]!.breaks.push(at);
        const got = inner();
        this.frames[this.frames.length - 1]!.breaks.pop();
        this.coerce(got, at.ty);
        return at.ty;
      }
      return inner();
    } finally {
      this.scope = outer;
    }
  }

  /** Whether the statement never ends. */
  private stmt(s: Stmt): boolean {
    if (s.k === 'let') {
      const ty = s.ty ? this.lower(s.ty) : this.t.fresh();
      if (s.init) {
        const got = this.expr(s.init, ty);
        if (s.ty) this.coerce(got, ty); else if (this.t.unify(ty, got) < 2 && this.t.shallow(ty).k === 'var') this.t.unify(ty, got.k === 'unknown' ? got : UNKNOWN);
        if (!s.ty) {
          const g = this.t.shallow(got);
          if (g.k === 'unknown') { if (s.els) this.block(s.els, NEVER); this.bind(s.pat, g, false); return false; }
        }
      }
      if (s.els) this.block(s.els, NEVER);
      this.bind(s.pat, ty, false);
      return false;
    }
    return this.t.shallow(this.expr(s.e, s.semi ? null : UNIT)).k === 'never';
  }

  /** What awaiting a value gives. `ask`: only when it is told. */
  private awaited(ty: Ty, ask = false): Ty | null {
    const { t } = this;
    const trait = t.stdTrait('future', 'Future');
    for (const step of t.autoderef(ty)) {
      if (step.k === 'unknown') return step;
      if (step.k === 'var') return ask ? null : UNKNOWN;
      if (!trait) break;
      const found = t.find(trait, step, null);
      if (found && found !== 'many' && (found.impl || found.ref)) {
        const out = t.shallow({ k: 'proj', self: step, trait, args: [], name: 'Output' });
        return out;
      }
      const into = t.stdTrait('future', 'IntoFuture');
      const via = into && step.k === 'adt' ? t.find(into, step, null) : null;
      if (via && via !== 'many' && via.impl) return t.shallow({ k: 'proj', self: step, trait: into!, args: [], name: 'Output' });
      if (step.k === 'ext') return this.fromOutside([step]);
    }
    return ask ? null : UNKNOWN;
  }

  // ── expressions ──

  private exprs(list: readonly Expr[]): void {
    for (const e of list) this.expr(e, null);
  }

  /** The type of an expression. `want`: what its place asks for, as far as that is known. */
  private expr(e: Expr, want: Ty | null): Ty {
    const { t } = this;
    switch (e.k) {
      case 'lit':
        switch (e.t) {
          case 'int': if (e.suffix) return prim(e.suffix); return t.fresh('int');
          case 'float': return e.suffix ? prim(e.suffix) : t.fresh('float');
          case 'str': return refTo(prim('str'));
          case 'bstr': return refTo({ k: 'array', ty: prim('u8') });
          case 'char': return prim('char');
          case 'byte': return prim('u8');
          default: return prim('bool');
        }
      case 'path': {
        const v = this.pathValue(e.path);
        if (v.fn && e.last !== undefined && e.path.segs.length > 1) {
          this.reach(this.record(e.last, { name: e.path.segs[e.path.segs.length - 1]!.name, fn: undefined, sure: true, how: 'value' }), v.fn);
        }
        return v.ty;
      }
      case 'un': {
        if (e.op === '(') return this.expr(e.e, want);
        if (e.op === '*') {
          const ty = t.shallow(this.expr(e.e, null));
          if (ty.k === 'ref' || ty.k === 'ptr') return ty.ty;
          if (ty.k === 'var') { this.settle(); const again = t.shallow(ty); return again.k === 'ref' ? again.ty : again.k === 'var' ? UNKNOWN : t.deref(again) ?? UNKNOWN; }
          if (ty.k === 'unknown') return ty;
          return t.deref(ty) ?? (ty.k === 'ext' ? this.fromOutside([ty]) : UNKNOWN);
        }
        const ty = t.shallow(this.expr(e.e, want));
        if (ty.k === 'adt' || ty.k === 'param') return this.operator(e.op === '-' ? 'Neg' : 'Not', ty, null);
        return ty.k === 'ref' ? ty.ty : ty;
      }
      case 'ref': {
        const w = want ? t.shallow(want) : null;
        return refTo(this.expr(e.e, w?.k === 'ref' ? w.ty : null), e.mut);
      }
      case 'bin': return this.binary(e);
      case 'assign': {
        const l = this.expr(e.l, null);
        const r = this.expr(e.r, e.op === '=' ? l : null);
        if (e.op === '=') this.coerce(r, l);
        else { const a = t.shallow(l); const b = t.shallow(r); if (b.k === 'var' && b.lit && a.k === 'prim') t.unify(a, b); }
        return UNIT;
      }
      case 'range': {
        const l = e.l ? this.expr(e.l, null) : null;
        const r = e.r ? this.expr(e.r, l) : null;
        if (l && r) t.unify(l, r);
        const of = l ?? r;
        if (!of) return t.std(['ops', 'RangeFull']);
        return t.std(['ops', l && r ? (e.inclusive ? 'RangeInclusive' : 'Range') : l ? 'RangeFrom' : 'RangeTo'], of);
      }
      case 'cast': this.expr(e.e, null); return this.lower(e.ty);
      case 'block': return this.block(e, want);
      case 'if': return this.within(() => {
        this.expr(e.cond, prim('bool'));
        const then = this.block(e.then, want);
        if (!e.els) return UNIT;
        return this.join(then, () => this.expr(e.els!, want ?? this.hint(then)));
      });
      case 'let': {
        // Its names are seen by what follows in the condition and by the block.
        const ty = this.expr(e.e, null);
        this.bind(e.pat, ty, false);
        return prim('bool');
      }
      case 'while': return this.within(() => {
        this.expr(e.cond, prim('bool'));
        this.loop(undefined, () => this.block(e.body, UNIT));
        return UNIT;
      });
      case 'loop': {
        const ty = want ?? t.fresh();
        const used = this.loop(e.label, () => this.block(e.body, UNIT), ty);
        return used ? ty : NEVER;
      }
      case 'for': {
        const item = this.itemOf(this.expr(e.iter, null));
        return this.within(() => {
          this.bind(e.pat, item, false);
          this.loop(undefined, () => this.block(e.body, UNIT));
          return UNIT;
        });
      }
      case 'match': {
        const on = this.expr(e.e, null);
        let out: Ty = NEVER;
        for (const arm of e.arms) {
          out = this.within(() => {
            this.bind(arm.pat, on, false);
            if (arm.guard) this.expr(arm.guard, prim('bool'));
            return this.join(out, () => this.expr(arm.body, want ?? this.hint(out)));
          });
        }
        return out;
      }
      case 'closure': return this.closure(e, null);
      case 'tuple': {
        if (e.es.length === 0) return UNIT;
        const w = want ? t.shallow(want) : null;
        return { k: 'tuple', tys: e.es.map((x, i) => this.fitted(x, w?.k === 'tuple' ? w.tys[i] ?? null : null)) };
      }
      case 'array': case 'repeat': {
        const w = want ? t.shallow(want) : null;
        const of = w?.k === 'array' || w?.k === 'slice' ? w.ty : t.fresh();
        for (const x of e.k === 'array' ? e.es : [e.e]) this.coerce(this.expr(x, of), of);
        if (e.k === 'repeat') this.expr(e.n, prim('usize'));
        return { k: 'array', ty: of };
      }
      case 'struct': return this.structLiteral(e, want);
      case 'ret': {
        const { ret } = this.frames[this.frames.length - 1]!;
        if (e.e) this.coerce(this.expr(e.e, ret), ret);
        return NEVER;
      }
      case 'break': {
        const list = this.frames[this.frames.length - 1]!.breaks;
        const at = e.label ? list.find((b) => b.label === e.label) : [...list].reverse().find((b) => b.label === undefined || !b.label.startsWith('block'));
        if (at) { (at as { used?: boolean }).used = true; if (e.e) this.coerce(this.expr(e.e, at.ty), at.ty); } else if (e.e) this.expr(e.e, null);
        return NEVER;
      }
      case 'continue': return NEVER;
      case 'field': return this.field(this.expr(e.e, null), e.name);
      case 'index': return this.index(this.expr(e.e, null), this.expr(e.i, null));
      case 'await': return this.awaited(this.expr(e.e, null)) ?? UNKNOWN;
      case 'try': return this.tried(this.expr(e.e, null));
      case 'call': return this.call(e, want);
      case 'mcall': return this.methodCall(e, want);
      case 'macro': return this.macro(e, want);
      default: return UNKNOWN;
    }
  }

  private fitted(e: Expr, want: Ty | null): Ty {
    const got = this.expr(e, want);
    if (!want) return got;
    this.coerce(got, want);
    return this.t.shallow(want).k === 'unknown' ? got : want;
  }

  private loop(label: string | undefined, f: () => void, ty: Ty = UNIT): boolean {
    const frame = this.frames[this.frames.length - 1]!;
    const at = { label, ty, used: false };
    frame.breaks.push(at);
    f();
    frame.breaks.splice(frame.breaks.indexOf(at), 1);
    return at.used;
  }

  /** What an earlier branch gave, where it says something. */
  private hint(ty: Ty): Ty | null {
    const s = this.t.shallow(ty);
    return s.k === 'never' || s.k === 'unknown' ? null : ty;
  }

  /** One type for two branches: the first that says what it is. */
  private join(first: Ty, next: () => Ty): Ty {
    const second = next();
    const a = this.t.shallow(first);
    if (a.k === 'never') return second;
    const b = this.t.shallow(second);
    if (b.k === 'never') return first;
    if (a.k === 'unknown') return b.k === 'unknown' && !b.outside ? b : second;
    this.coerce(second, first);
    return first;
  }

  private tried(ty: Ty): Ty {
    const { t } = this;
    let s = t.shallow(ty);
    if (s.k === 'var') { this.settle(); s = t.shallow(ty); }
    if (s.k === 'adt') {
      if (t.isStd(s, 'Result') || t.isStd(s, 'Option')) return s.args[0] ?? UNKNOWN;
      if (t.isStd(s, 'Poll')) {
        const inner = t.shallow(s.args[0] ?? UNKNOWN);
        if (t.isStd(inner, 'Result')) return { k: 'adt', it: s.it, args: [inner.args[0]!] };
        if (t.isStd(inner, 'Option')) { const r = t.shallow(inner.args[0]!); if (t.isStd(r, 'Result')) return { k: 'adt', it: s.it, args: [{ k: 'adt', it: inner.it, args: [r.args[0]!] }] }; }
      }
      return UNKNOWN;
    }
    return s.k === 'ext' ? this.fromOutside([s]) : s.k === 'unknown' ? s : UNKNOWN;
  }

  private itemOf(ty: Ty): Ty {
    const { t } = this;
    let s = t.shallow(ty);
    if (s.k === 'var') { this.settle(); s = t.shallow(ty); }
    if (s.k === 'unknown') return s;
    if (s.k === 'ext') return this.fromOutside([s]);
    const trait = t.stdTrait('iter', 'IntoIterator');
    if (!trait) return UNKNOWN;
    const out = t.shallow({ k: 'proj', self: s, trait, args: [], name: 'Item' });
    if (out.k !== 'proj' && out.k !== 'unknown') return out;
    // `for x in &thing`, whose `IntoIterator` another crate's macro wrote.
    return out.k === 'unknown' ? out : t.boundsOn(s, t.env).length > 0 ? out : UNKNOWN;
  }

  private field(on: Ty, name: string): Ty {
    const { t } = this;
    let last: Ty = UNKNOWN;
    let s = t.shallow(on);
    if (s.k === 'var') { this.settle(); s = t.shallow(on); }
    for (const step of t.autoderef(s)) {
      last = step;
      if (step.k === 'tuple') { const i = Number(name); if (step.tys[i]) return step.tys[i]!; }
      if (step.k === 'adt') {
        const f = t.fieldsOf(step, null).find((x) => x.name === name);
        if (f) return f.ty;
      }
      if (foreign(step)) {
        // A guard or a wrapper of another crate leads to the fields of what it holds.
        for (const h of t.fromOutside([step]).holds ?? []) {
          const f = h.k === 'adt' ? t.fieldsOf(h, null).find((x) => x.name === name) : undefined;
          if (f) return f.ty;
        }
      }
    }
    return last.k === 'unknown' ? last : last.k === 'ext' ? this.fromOutside([last]) : UNKNOWN;
  }

  private index(on: Ty, by: Ty): Ty {
    const { t } = this;
    const i = t.shallow(by);
    const range = i.k === 'adt' && i.it.std && i.it.n.name.startsWith('Range');
    let last: Ty = UNKNOWN;
    for (const step of t.autoderef(on)) {
      last = step;
      if (step.k === 'slice' || step.k === 'array') return range ? { k: 'slice', ty: step.ty } : step.ty;
      if (step.k === 'prim' && step.name === 'str') return step;
      if (step.k !== 'adt' && step.k !== 'param') continue;
      if (t.isStd(step, 'Vec')) return range ? { k: 'slice', ty: step.args[0]! } : step.args[0]!;
      const trait = t.stdTrait('ops', 'Index');
      if (!trait) continue;
      const found = t.find(trait, step, [by]);
      if (found) return t.shallow({ k: 'proj', self: step, trait, args: [by], name: 'Output' });
    }
    return last.k === 'unknown' ? last : last.k === 'ext' ? this.fromOutside([last]) : UNKNOWN;
  }

  private operator(name: string, l: Ty, r: Ty | null): Ty {
    const { t } = this;
    const trait = t.stdTrait('ops', name);
    if (!trait) return UNKNOWN;
    const found = t.find(trait, l, r ? [r] : null);
    if (!found || found === 'many') return UNKNOWN;
    if (!found.impl && !found.ref) return l;
    const out = t.shallow({ k: 'proj', self: l, trait, args: r ? [r] : [], name: 'Output' });
    return out;
  }

  private binary(e: Extract<Expr, { k: 'bin' }>): Ty {
    const { t } = this;
    if (e.op === '&&' || e.op === '||') {
      // `a && let Some(b) = c && …`: the names reach to the right.
      this.expr(e.l, prim('bool'));
      this.expr(e.r, prim('bool'));
      return prim('bool');
    }
    const l = this.expr(e.l, null);
    const r = this.expr(e.r, COMPARISONS.has(e.op) ? l : null);
    const peel = (x: Ty): Ty => { let s = t.shallow(x); while (s.k === 'ref') s = t.shallow(s.ty); return s; };
    const a = peel(l);
    const b = peel(r);
    if (COMPARISONS.has(e.op)) {
      if (a.k === 'var' || b.k === 'var') t.unify(a, b);
      return prim('bool');
    }
    const shift = e.op === '<<' || e.op === '>>';
    if (a.k === 'prim' || (a.k === 'var' && a.lit)) {
      if (!shift && (b.k === 'prim' || b.k === 'var')) t.unify(a, b);
      return b.k === 'adt' || b.k === 'ext' || b.k === 'unknown' ? (b.k === 'adt' ? this.operator(OPERATOR_TRAITS[e.op]!, a, b) : UNKNOWN) : a;
    }
    if (a.k === 'var') return b.k === 'prim' ? b : UNKNOWN;
    if (a.k === 'adt' || a.k === 'param' || a.k === 'proj') return this.operator(OPERATOR_TRAITS[e.op]!, a, r);
    return a.k === 'unknown' ? a : a.k === 'ext' ? this.fromOutside([a]) : UNKNOWN;
  }

  private structLiteral(e: Extract<Expr, { k: 'struct' }>, want: Ty | null): Ty {
    const { t } = this;
    const names = e.path.segs.map((s) => s.name);
    let ty: Ty | null = null;
    let variant: string | null = null;
    const def = names[0] === 'Self' || e.path.self ? null : this.pathDef(e.path, 'type');
    if (def) {
      ty = t.defType(def, e.path.segs, this.here(), this.fresh);
      if (def.k === 'variant') variant = def.v.name;
    } else {
      // `Self { … }`, `Self::Variant { … }`, `Alias::Variant { … }`.
      ty = this.lower({ k: 'path', path: e.path });
      const s = t.shallow(ty);
      if (s.k === 'adt' && s.it.n.kind === 'enum') variant = names[names.length - 1]!;
    }
    const s = ty ? t.shallow(ty) : UNKNOWN;
    if (s.k === 'adt') {
      if (want && t.probe(() => t.unify(s, want)) === 2) t.unify(s, want);
      const fields = t.fieldsOf(s, variant);
      for (const f of e.fields) {
        const to = fields.find((x) => x.name === f.name)?.ty ?? null;
        const got = this.expr(f.e, to);
        if (to) this.coerce(got, to);
      }
      if (e.base) this.coerce(this.expr(e.base, s), s);
      return s;
    }
    for (const f of e.fields) this.expr(f.e, null);
    if (e.base) this.expr(e.base, null);
    return s;
  }

  /** `expected`: the parameters and result a bound asks of it. */
  private closure(e: ClosureN, expected: { params: Ty[] | null; ret: Ty | null } | null): Ty {
    const { t } = this;
    const params = e.params.map((p, i) => {
      const from = expected?.params?.[i] ?? t.fresh();
      if (!p.ty) return from;
      const ty = this.lower(p.ty);
      t.unify(ty, from);
      return ty;
    });
    const ret = e.ret ? this.lower(e.ret) : t.fresh();
    let out: Ty = ret;
    if (e.isAsync) out = t.future(ret);
    else if (expected?.ret && !e.ret) t.unify(ret, expected.ret);
    this.within(() => {
      e.params.forEach((p, i) => this.bind(p.pat, params[i]!, false));
      this.frames.push({ ret, breaks: [] });
      const got = this.expr(e.body, ret);
      this.frames.pop();
      const r = t.shallow(ret);
      if (r.k === 'var' && t.shallow(got).k === 'unknown') t.unify(r, got);
      else if (t.shallow(got).k !== 'never') this.coerce(got, ret);
    });
    return { k: 'closure', params, ret: out };
  }

  // ── paths ──

  /**
   * What a path in an expression is: its type, and the function when it names
   * one.
   */
  private pathValue(path: PathN): { ty: Ty; fn?: Method; local?: boolean; outside?: boolean; ctor?: boolean } {
    const { t } = this;
    const { segs } = path;
    const last = segs[segs.length - 1]!;
    if (!path.self && !path.global && segs.length === 1) {
      const ty = this.local(last.name);
      // A function the block declares after a local of its name isn't a thing; the local is nearer.
      if (ty) return { ty, local: true };
      if (last.name === 'Self') {
        const self = this.selfTy();
        return self?.k === 'adt' ? this.maker(self, null) : { ty: UNKNOWN };
      }
    }
    const named = path.self || segs[0]!.name === 'Self' ? null : this.pathDef(path, 'value');
    // `Bytes::from_request`: another crate's type, whose function may be of a trait of the project's.
    const def = named?.k === 'ext' && segs.length > 1 && /^[A-Z]/.test(segs[segs.length - 2]!.name) ? null : named;
    if (def) {
      if (def.k === 'fn') return this.fnValue({ fn: def.it, map: new Map(), self: null, trait: null, args: [], sure: true }, last.args);
      if (def.k === 'const') t.note(def.it);
      if (def.k === 'const') return { ty: t.lower(def.it.n.ty, { up: null, scope: def.it.scope, generics: { params: [], where: [] }, params: new Map(), self: null, trait: null, impl: null, preds: [] }), outside: def.it.std };
      if (def.k === 'ext') return def.loose ? { ty: UNKNOWN } : { ty: { ...OUTSIDE, crate: def.path[0] }, outside: true };
      if (def.k === 'adt' || def.k === 'variant') {
        const ty = t.defType(def, segs, this.here(), this.fresh)!;
        return this.maker(ty, def.k === 'variant' ? def.v.name : null);
      }
      return { ty: UNKNOWN };
    }
    // Through a type: `T::new`, `<T as Trait>::f`, `Trait::f`.
    let owner: Ty;
    if (path.self && segs.length === 1) {
      owner = this.lower(path.self);
      if (path.trait) return this.traitFn(path.trait, owner, last.name, last.args);
    } else {
      if (segs.length < 2 && !path.self) return { ty: UNKNOWN };
      const before: PathN = { ...path, segs: segs.slice(0, -1) };
      const at = before.self || before.segs[0]!.name === 'Self' ? null : this.pathDef(before, 'type');
      if (at?.k === 'trait') return this.traitFn(before, null, last.name, last.args);
      if (at?.k === 'mod') return { ty: UNKNOWN };
      // A type of another crate may have a function by a trait of the project's; a module of one has none.
      if (at?.k === 'ext' && !/^[A-Z]/.test(before.segs[before.segs.length - 1]!.name)) return { ty: OUTSIDE, outside: true };
      owner = this.lower({ k: 'path', path: before });
    }
    const s = t.shallow(owner);
    if (s.k === 'adt' && s.it.n.kind === 'enum' && s.it.n.variants.some((v) => v.name === last.name)) return this.maker(s, last.name);
    const found = t.assoc(s, last.name, this.scope);
    if (found === 'outside') return { ty: this.fromOutside([s]), outside: true };
    if (found === 'unknown') return { ty: UNKNOWN };
    if (!('fn' in found)) return { ty: found.ty };
    return this.fnValue(found, last.args);
  }

  private traitFn(path: PathN, self: Ty | null, name: string, targs: TyN[] | undefined): { ty: Ty; fn?: Method; outside?: boolean } {
    const { t } = this;
    const ref = t.lowerTrait(path, this.here(), this.fresh);
    if (!ref) return { ty: UNKNOWN };
    const on = self ?? t.fresh();
    if (typeof ref.trait === 'string') {
      // An impl of the project's for the outside trait.
      for (const fn of self ? t.foreignFns(name, traitName(ref.trait), self) : []) {
        const impl = fn.owner as Impl;
        const map = t.freshMap(t.ctxOf(impl));
        const header = t.subst(t.headerOf(impl).self, map);
        if (t.probe(() => t.unify(header, on)) === 2) { t.unify(header, on); return this.fnValue({ fn, map, self: null, trait: null, args: [], sure: true }, targs); }
      }
      return { ty: self ? this.fromOutside([self]) : OUTSIDE, outside: true };
    }
    let trait = ref.trait;
    let args = ref.args;
    let fn = trait.fns.get(name);
    if (!fn) {
      for (const sup of t.boundsOn({ k: 'bounds', dyn: false, refs: [ref] }, t.env)) {
        const f = typeof sup.trait === 'string' ? undefined : sup.trait.fns.get(name);
        if (f) { fn = f; trait = sup.trait as Trait; args = sup.args; break; }
      }
    }
    if (!fn) return { ty: UNKNOWN };
    const full = trait.n.generics.params.map((_, i) => args[i] ?? t.fresh());
    return this.fnValue({ fn, map: t.traitMap(trait, on, full), self: on, trait, args: full, sure: true }, targs);
  }

  /** A struct or variant named as a value: itself, or, where it holds a tuple, the function that makes one. */
  private maker(ty: Ty, variant: string | null): { ty: Ty; ctor: boolean } {
    const { t } = this;
    const s = t.shallow(ty);
    if (s.k !== 'adt') return { ty: s, ctor: true };
    const shape = variant === null ? s.it.n.shape : s.it.n.variants.find((v) => v.name === variant)?.shape;
    if (shape !== 'tuple') return { ty: s, ctor: true };
    return { ty: { k: 'fn', params: t.fieldsOf(s, variant).map((f) => f.ty), ret: s }, ctor: true };
  }

  /** A function as a value: its signature with fresh generics, or the ones written. */
  private fnValue(m: Method, targs: TyN[] | undefined): { ty: Ty; fn: Method } {
    const sig = this.instantiate(m, targs);
    return { ty: { k: 'fn', params: sig.self ? [sig.self, ...sig.params] : sig.params, ret: sig.ret, of: m }, fn: m };
  }

  private instantiate(m: Method, targs: TyN[] | undefined): { self: Ty | null; params: Ty[]; ret: Ty } {
    const { t } = this;
    t.note(m.fn);
    const sig = t.sigOf(m.fn);
    const map = new Map(m.map);
    let i = 0;
    for (const p of t.ctxOf(m.fn).params.values()) {
      const written = targs?.[i++];
      map.set(p, written ? this.lower(written) : t.fresh());
    }
    for (const p of sig.anon) map.set(p, t.fresh());
    const ctx = t.ctxOf(m.fn);
    const preds = m.fn.owner || ctx.params.size > 0 ? t.predsOf(ctx) : [];
    this.owe(m.open ? preds.filter((p) => p.ref.trait !== m.trait) : preds, map);
    this.owe(sig.preds, map);
    return { self: sig.self && t.subst(sig.self, map), params: sig.params.map((p) => t.subst(p, map)), ret: t.subst(sig.ret, map) };
  }

  // ── calls ──

  /** Infer arguments against parameters: the closures last, once the others have said what they can. */
  private args(list: readonly Expr[], params: readonly Ty[], ret: Ty | null, want: Ty | null): Ty[] {
    const { t } = this;
    const types: Ty[] = [];
    if (ret && want) {
      const r = t.shallow(ret);
      const w = t.shallow(want);
      if (r.k !== 'var' && w.k !== 'var' && w.k !== 'unknown' && t.probe(() => t.unify(r, w)) === 2) {
        // Only what it says of the arguments; the value may still be coerced.
        if (!this.hasBounds(w)) t.unify(r, w);
      }
    }
    const closures: number[] = [];
    list.forEach((a, i) => {
      if (this.closureOf(a)) { closures.push(i); return; }
      const to = params[i] ?? null;
      const got = (types[i] = this.expr(a, to));
      if (to) this.coerce(got, to);
    });
    this.settle();
    for (const i of closures) {
      const c = this.closureOf(list[i]!)!;
      const to = params[i];
      const ty = (types[i] = this.closure(c, to ? this.expectedOf(to) : null));
      if (to) this.coerce(ty, to);
      this.settle();
    }
    return types;
  }

  private hasBounds(ty: Ty, depth = 0): boolean {
    const s = this.t.shallow(ty);
    if (s.k === 'bounds') return true;
    if (depth > 4) return false;
    return s.k === 'adt' ? s.args.some((a) => this.hasBounds(a, depth + 1)) : s.k === 'ref' ? this.hasBounds(s.ty, depth + 1) : false;
  }

  private closureOf(e: Expr): ClosureN | null {
    return e.k === 'closure' ? e : e.k === 'un' && e.op === '(' ? this.closureOf(e.e) : null;
  }

  /** What a closure in this place is handed and gives. */
  private expectedOf(to: Ty): { params: Ty[] | null; ret: Ty | null } | null {
    const { t } = this;
    const s = t.shallow(to);
    const read = (ref: TraitRef): { params: Ty[] | null; ret: Ty | null } | null => {
      if (!FN_TRAITS.test(traitName(ref.trait))) return null;
      const args = ref.args[0] ? t.shallow(ref.args[0]) : null;
      return { params: args?.k === 'tuple' ? args.tys : null, ret: ref.assoc?.get('Output') ?? null };
    };
    if (s.k === 'bounds') {
      for (const ref of s.refs) { const got = read(ref); if (got) return got; }
      return null;
    }
    if (s.k === 'fn') return { params: s.params, ret: s.ret };
    if (s.k !== 'var') return null;
    for (const o of this.pending) if (t.shallow(o.ty) === s) { const got = read(o.ref); if (got) return got; }
    return null;
  }

  /** What a path or a name reaches: for a trait's function, the impl's, once the types are all in. */
  private reach(target: CallTarget, m: Method): Late | null {
    target.fn = this.ours(m.fn);
    target.sure = m.sure;
    if (!m.trait || !m.self || m.fn.owner?.e !== 'trait') return null;
    const late: Late = { target, fn: m.fn, self: m.self, args: m.args, open: m.open };
    this.late.push(late);
    return late;
  }

  /** What the arguments of a call say of its trait's own, where the types of the parameters take nothing from them. */
  private told(m: Method, got: readonly Ty[]): Ty[] {
    const { t } = this;
    const args = m.args.map(() => t.fresh());
    const map = t.traitMap(m.trait!, m.self!, args);
    const sig = t.sigOf(m.fn);
    (sig.self ? [sig.self, ...sig.params] : sig.params).forEach((p, i) => { if (got[i]) t.unify(t.subst(p, map), got[i]!); });
    return args.map((a, i) => { const s = t.shallow(a); return m.open || s.k === 'unknown' ? a : m.args[i]!; });
  }

  private call(e: Extract<Expr, { k: 'call' }>, want: Ty | null): Ty {
    const { t } = this;
    const f = e.f;
    if (f.k !== 'path') {
      const ty = this.expr(f, null);
      return this.callValue(ty, e.args, want);
    }
    const name = f.path.segs[f.path.segs.length - 1]!.name;
    const how = f.path.segs.length > 1 || f.path.self ? 'path' : 'name';
    const v = this.pathValue(f.path);
    const target = this.record(e.s, { name, fn: undefined, sure: true, how });
    if (v.local) {
      const held = t.shallow(v.ty);
      target.fn = null;
      // `let run = jobs::run; run(…)`.
      if (held.k === 'fn' && held.of) this.reach(target, held.of);
      return this.callValue(v.ty, e.args, want);
    }
    if (v.ctor) {
      target.ctor = true;
      const ty = t.shallow(v.ty);
      if (ty.k !== 'fn') { this.exprs(e.args); return ty; }
      this.args(e.args, ty.params, ty.ret, want);
      return ty.ret;
    }
    if (v.fn) {
      const m = v.fn;
      const late = this.reach(target, m);
      const ty = v.ty as Extract<Ty, { k: 'fn' }>;
      const got = this.args(e.args, ty.params, ty.ret, want);
      if (late && m.args.length > 0) late.args = this.told(m, got);
      return ty.ret;
    }
    if (v.outside) {
      const own = how === 'path' && !f.path.self ? this.ofOutsideTrait(f.path, e.args, want) : null;
      if (own) {
        target.fn = this.ours(own.fn.fn);
        target.sure = own.fn.sure;
        const ty = own.ty as Extract<Ty, { k: 'fn' }>;
        if (own.first) this.coerce(own.first, ty.params[0]!);
        this.args(own.first ? e.args.slice(1) : e.args, own.first ? ty.params.slice(1) : ty.params, ty.ret, want);
        return ty.ret;
      }
      target.fn = null;
      const got = this.handed([v.ty], e.args, f.path.segs[f.path.segs.length - 1]!.args);
      return t.shallow(v.ty).k === 'unknown' ? got : this.callResult(v.ty);
    }
    return this.callValue(v.ty, e.args, want);
  }

  /**
   * `ser::Serialize::serialize(&self.inner, s)`, `de::Error::custom(e)`: the
   * project's impl of another crate's trait, by the type of the argument that
   * is its `self`, or else by what the call has to give. Null when none of the
   * project's is meant; `first` is the type of the argument once read.
   */
  private ofOutsideTrait(path: PathN, list: readonly Expr[], want: Ty | null): { ty: Ty; fn: Method; first: Ty | null } | null {
    const { t } = this;
    const { segs } = path;
    const trait = segs[segs.length - 2]!.name;
    const last = segs[segs.length - 1]!;
    if (!/^[A-Z]/.test(trait)) return null;
    const named = this.traitNamed(path);
    const some = t.foreignFns(last.name, named).next().value as Fn | undefined;
    if (!some) return null;
    const method = some.n.self !== undefined && list.length > 0;
    if (!method && !want) return null;
    const first = method ? this.expr(list[0]!, null) : null;
    for (const on of first ? [...t.autoderef(first)].flatMap((s) => [s, refTo(s)]) : [want!]) {
      if (t.shallow(on).k === 'var' || t.shallow(on).k === 'unknown') continue;
      for (const fn of t.foreignFns(last.name, named, on)) {
        const map = t.freshMap(t.ctxOf(fn.owner as Impl));
        const self = t.subst(method ? t.sigOf(fn).self! : t.headerOf(fn.owner as Impl).self, map);
        if (t.probe(() => t.unify(self, on)) !== 2) continue;
        t.unify(self, on);
        return { ...this.fnValue({ fn, map, self: null, trait: null, args: [], sure: true }, last.args), first };
      }
    }
    if (first) return { ty: { k: 'fn', params: [first], ret: this.fromOutside([first]) }, fn: OUTSIDE_FN, first };
    return null;
  }

  /** The name a path's trait has where it is declared: `use ser::Serialize as _S`. */
  private traitNamed(path: PathN): string {
    const def = this.pathDef({ ...path, segs: path.segs.slice(0, -1) }, 'type');
    return def?.k === 'ext' ? def.path[def.path.length - 1]! : path.segs[path.segs.length - 2]!.name;
  }

  private callResult(ty: Ty): Ty {
    const s = this.t.shallow(ty);
    return s.k === 'fn' || s.k === 'closure' ? s.ret : UNKNOWN;
  }

  /** Call a value: a closure, a function pointer, something that is `Fn`. */
  private callValue(ty: Ty, list: readonly Expr[], want: Ty | null): Ty {
    const { t } = this;
    for (const step of t.autoderef(ty)) {
      if (step.k === 'fn' || step.k === 'closure') { this.args(list, step.params, step.ret, want); return step.ret; }
      if (step.k === 'param' || step.k === 'bounds' || step.k === 'proj') {
        for (const ref of t.boundsOn(step, t.env)) {
          if (!FN_TRAITS.test(traitName(ref.trait))) continue;
          const args = ref.args[0] ? t.shallow(ref.args[0]) : UNKNOWN;
          this.args(list, args.k === 'tuple' ? args.tys : [], null, null);
          const out = ref.assoc?.get('Output') ?? UNKNOWN;
          return traitName(ref.trait).startsWith('Async') ? t.future(out) : out;
        }
      }
    }
    this.args(list, [], null, null);
    return UNKNOWN;
  }

  private methodCall(e: Extract<Expr, { k: 'mcall' }>, want: Ty | null): Ty {
    const { t } = this;
    const recv = this.expr(e.recv, null);
    let s = t.shallow(recv);
    if (s.k === 'var' || (s.k === 'ref' && t.shallow(s.ty).k === 'var')) { this.settle(); s = t.shallow(recv); }
    const target = this.record(e.s, { name: e.name, fn: undefined, sure: true, how: 'method' });
    const m = t.method(s, e.name, this.scope);
    target.from = this.readSoFar();
    if (m === 'outside') {
      target.fn = null;
      return this.handed([s], e.args, e.targs);
    }
    if (m === 'unknown') {
      this.args(e.args, [], null, null);
      return UNKNOWN;
    }
    target.fn = this.ours(m.fn);
    target.sure = m.sure;
    const sig = this.instantiate(m, e.targs);
    if (m.trait && m.self && m.fn.owner?.e === 'trait') {
      const on = t.shallow(m.self);
      if (!m.fn.std && (on.k === 'var' || !m.sure)) this.late.push({ target, fn: m.fn, self: m.self, args: m.args });
      else if (!m.fn.std && on.k !== 'param' && on.k !== 'bounds' && on.k !== 'proj') this.late.push({ target, fn: m.fn, self: m.self, args: m.args });
    }
    if (sig.self) {
      // `Option<&T>::cloned` and the like say what `T` is through their own `self`.
      const at = t.shallow(s);
      if (sig.self.k !== 'ref' && sig.self.k !== 'param') t.unify(sig.self, at);
    }
    this.args(e.args, sig.params, sig.ret, want);
    return sig.ret;
  }

  /** Hand arguments to another crate's function, its closures last: what it may give them, and give back. */
  private handed(on: Ty[], list: readonly Expr[], targs: readonly TyN[] | undefined): Ty {
    const told = [...on];
    for (const a of targs ?? []) told.push(this.lower(a));
    for (const a of list) if (!this.closureOf(a)) told.push(this.expr(a, null));
    for (const a of list) {
      const c = this.closureOf(a);
      if (!c) continue;
      const from = this.fromOutside(told);
      told.push(this.closure(c, from === UNKNOWN ? null : { params: c.params.map(() => from), ret: null }));
    }
    return this.fromOutside(told);
  }

  private depth = 0;

  /** What a macro of the project's puts here. */
  private written(e: Extract<Expr, { k: 'macro' }>): { text: string; origin(at: number): number; block: Block } | null {
    if (this.depth >= MAX_EXPANDING || this.expansions >= MAX_EXPANSIONS) return null;
    const { file } = this.body.scope;
    const got = this.t.project.expand(e.name, file, Math.max(0, this.source.origin(e.s)), this.source.text, e.range, STD_MACROS.has(e.name));
    if (!got) return null;
    this.expansions++;
    const block = parseRustStatements(got.text);
    return block && { text: got.text, origin: got.origin, block };
  }

  private macro(e: Extract<Expr, { k: 'macro' }>, want: Ty | null): Ty {
    const { t } = this;
    if (!RUST_EXPRESSION_MACROS.has(e.name)) {
      const from = this.source.origin(e.range[0]);
      const to = this.source.origin(e.range[1] - 1);
      if (from >= 0 && to >= from) this.opaque.push([from, to + 1]);
    }
    const written = this.written(e);
    if (written) {
      const outer = this.source;
      this.source = { text: written.text, origin: (at) => { const from = at < 0 ? -1 : written.origin(at); return from < 0 ? -1 : outer.origin(from); } };
      this.depth++;
      try {
        return this.block(written.block, want);
      } finally {
        this.depth--;
        this.source = outer;
      }
    }
    if (RUST_QUOTING_MACROS.has(e.name) || (e.braces && !written && !CODE_IN_BRACES.has(e.name) && !RUST_EXPRESSION_MACROS.has(e.name))) return UNKNOWN;
    if (e.stmts) { this.block(e.stmts, null); return UNKNOWN; }
    const string = (): Ty => t.std(['string', 'String']);
    switch (e.name) {
      case 'vec': {
        const w = want ? t.shallow(want) : null;
        const of = w && t.isStd(w, 'Vec') ? w.args[0]! : t.fresh();
        for (const a of e.args) { const got = this.expr(a, of); if (t.probe(() => t.unify(got, of)) > 0 || e.args.indexOf(a) === 0) this.coerce(got, of); }
        return t.std(['vec', 'Vec'], of);
      }
      case 'format': this.exprs(e.args); return string();
      case 'format_args': this.exprs(e.args); return t.std(['fmt', 'Arguments']);
      case 'print': case 'println': case 'eprint': case 'eprintln': case 'assert': case 'assert_eq': case 'assert_ne':
      case 'debug_assert': case 'debug_assert_eq': case 'debug_assert_ne': this.exprs(e.args); return UNIT;
      case 'panic': case 'todo': case 'unimplemented': case 'unreachable': case 'bail': case 'compile_error': this.exprs(e.args); return NEVER;
      case 'matches': this.exprs(e.args); return prim('bool');
      case 'write': case 'writeln': {
        const to = e.args[0] ? this.expr(e.args[0], null) : UNKNOWN;
        this.exprs(e.args.slice(1));
        for (const step of t.autoderef(to)) if (t.isStd(step, 'Formatter') || t.isStd(step, 'String')) return { k: 'adt', it: t.stdAdt('result', 'Result')!, args: [UNIT, t.std(['fmt', 'Error'])] };
        return { k: 'adt', it: t.stdAdt('result', 'Result')!, args: [UNIT, t.std(['io', 'Error'])] };
      }
      case 'dbg': return e.args.length === 1 ? this.expr(e.args[0]!, want) : (this.exprs(e.args), UNKNOWN);
      case 'concat': case 'stringify': case 'env': case 'include_str': case 'file': case 'module_path': return refTo(prim('str'));
      case 'include_bytes': return refTo({ k: 'array', ty: prim('u8') });
      case 'option_env': return t.std(['option', 'Option'], refTo(prim('str')));
      case 'line': case 'column': return prim('u32');
      case 'cfg': return prim('bool');
      case 'ready': {
        const got = t.shallow(e.args[0] ? this.expr(e.args[0], null) : UNKNOWN);
        return t.isStd(got, 'Poll') ? got.args[0]! : got.k === 'unknown' ? got : UNKNOWN;
      }
      case 'pin': if (e.args.length === 1) return t.std(['pin', 'Pin'], refTo(this.expr(e.args[0]!, null), true)); break;
      default:
    }
    this.exprs(e.args);
    return UNKNOWN;
  }
}
