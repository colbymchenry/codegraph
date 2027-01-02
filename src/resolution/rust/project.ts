/**
 * What a project's Rust files declare, as the compiler sees it: the packages
 * and their crates (a library, each binary, and each test, example and bench,
 * which are programs of their own), each crate's tree of modules from its root
 * file, and the name lookup of `use`, globs, blocks and the prelude over them.
 *
 * The standard library stands here too, as the declarations in
 * ./std-library.ts, read by the same parser. Everything else from outside the
 * project is known by its path only (`ext`).
 */
import * as path from 'path';
import type { ResolutionContext } from '../types';
import { parsePackageName, parseTargetPaths } from '../frameworks/cargo-workspace';
import { rustManifestDependencies } from '../name-matcher';
import { RUST_STD_LIBRARY } from './std-library';
import { expandMacro, readMacroRules } from './macros';
import { parseRustFile, type RustNames, type AdtN, type AliasN, type BlockItems, type ConstN, type FileSyntax, type FnN, type ImplN, type InvokeN, type Item, type TraitN, type VariantN } from './syntax';

export interface Crate {
  name: string;
  /** Declared here as the standard library; its items have no place in the graph. */
  std: boolean;
  root: Scope | null;
  /** The names its code can start a path with → a project crate, or null for one from outside. */
  /** ('macros': one of the project's that hands out procedural macros, and so nothing else.) */
  externs: Map<string, () => Crate | 'macros' | null>;
}

interface Glob { segs: string[]; global: boolean; pub: boolean }
interface Use { segs: string[]; global: boolean; pub: boolean }

/** A module, or a block of a function that declares items. */
export interface Scope {
  crate: Crate;
  file: string;
  name: string;
  /** The module around a module. */
  up: Scope | null;
  /** The scope around a block, whose names it sees; null for a module, which sees none of its parent's. */
  outer: Scope | null;
  types: Map<string, Def[]>;
  values: Map<string, Def[]>;
  uses: Map<string, Use[]>;
  globs: Glob[];
  /** `use … as _`. */
  anonymous: Use[];
  memo: Map<string, Def | null>;
  traits?: Set<Trait>;
  /** What `outsideGlob` found. */
  outside?: readonly string[] | null;
  /** The traits it declares itself. */
  own?: Trait[];
}

interface Entity { scope: Scope; file: string; std: boolean }
export interface Fn extends Entity { e: 'fn'; n: FnN; owner: Impl | Trait | null; ctx?: unknown; sig?: unknown }
export interface Adt extends Entity { e: 'adt'; n: AdtN; ctx?: unknown; shape?: unknown; derived?: Set<string> }
export interface Trait extends Entity { e: 'trait'; n: TraitN; fns: Map<string, Fn>; types: Map<string, AliasN>; ctx?: unknown; supers?: unknown }
export interface Impl extends Entity { e: 'impl'; n: ImplN; fns: Map<string, Fn>; types: Map<string, AliasN>; ctx?: unknown; header?: unknown; of?: Trait | string | null }
export interface Alias extends Entity { e: 'alias'; n: AliasN; ctx?: unknown; busy?: boolean }
export interface Const extends Entity { e: 'const'; n: ConstN }

export type Def =
  | { k: 'mod'; scope: Scope; hidden?: boolean }
  | { k: 'adt'; it: Adt }
  | { k: 'variant'; it: Adt; v: VariantN }
  | { k: 'trait'; it: Trait }
  | { k: 'alias'; it: Alias }
  | { k: 'fn'; it: Fn }
  | { k: 'const'; it: Const }
  /** Another crate's. `loose`: of a name that no manifest declares, so it may be none. `macros`: of the project's own procedural macros. */
  | { k: 'ext'; path: string[]; loose?: boolean; macros?: boolean };

/** A body to follow values through: a function's, or a constant's value. */
export interface Body { from: number; to: number; fn: Fn | null; value: Const | null; scope: Scope; owner: Impl | Trait | null }

export interface RustFile {
  path: string;
  syntax: FileSyntax;
  /** Its bodies in the order they start, as the first crate that holds the file reads them. */
  bodies: Body[];
  /** The scopes its blocks make, by the offset of their `{`, likewise. */
  blocks: Map<number, Scope>;
  placed: boolean;
}

type Ns = 'type' | 'value';

/** A `macro_rules!` of the project. */
interface Macro { file: string; at: number; pkg: string; range: readonly [number, number]; rules?: ReturnType<typeof readMacroRules> }
const MAX_EXPANSIONS = 24;

interface Package { dir: string; name: string; libName: string; manifest: string; macros: boolean; lib: Crate | null; deps: Map<string, { dir: string | null; pkg: string; dev: boolean }> }

const NO_TYPES: Map<string, AliasN> = new Map();
const STD_NAMES = ['std', 'core', 'alloc'];
const join = (dir: string, rel: string): string => {
  const joined = path.posix.normalize(dir === '' ? rel : `${dir}/${rel}`).replace(/\/+$/, '');
  return joined === '.' ? '' : joined;
};
const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/** The project-independent part: the standard library, read once for the process. */
let stdSyntax: FileSyntax | null = null;

/**
 * One question's names on the way to an answer. Modules bring in each other's
 * by `*`, in rings at times, so a name asked for again while it is open has no
 * answer there, and one that found nothing only because of that is not asked
 * again until the open one is settled.
 */
class Lookup {
  /** The names being looked up, each at its depth. */
  readonly open = new Map<string, number>();
  /** Those that came to nothing, and the depth of the open name that waits on. */
  readonly dead = new Map<string, { scope: Scope; key: string; on: number }>();
  /** The dead, in the order they came. */
  readonly trail: string[] = [];
  /** The outermost open name that what was looked up since waits on. */
  on = Infinity;
}

/** What was read of a project's files, by the text it was read from, to outlast an edit of a few of them. */
export class RustSyntax {
  readonly names: RustNames = { words: new Map(), types: new Map() };
  private files = new Map<string, { hash: string | undefined; syntax: FileSyntax }>();
  private hashes: ReadonlyMap<string, string> | undefined;

  /** The project is about to be read anew: whatever is no longer as it was is read again. */
  renew(context: ResolutionContext): void {
    const hashes = (this.hashes = context.getFileHashes?.());
    for (const [p, { hash }] of this.files) if (hash === undefined || hashes?.get(p) !== hash) this.files.delete(p);
  }

  of(p: string, context: ResolutionContext): FileSyntax | null {
    const hit = this.files.get(p);
    if (hit) return hit.syntax;
    const src = context.readFile(p);
    if (src === null) return null;
    const syntax = parseRustFile(src, this.names);
    this.files.set(p, { hash: this.hashes?.get(p), syntax });
    return syntax;
  }
}

export class RustProject {
  readonly files = new Map<string, RustFile>();
  readonly std: Crate;
  /** A name → the methods of the impls and traits that declare it. */
  private readonly implFns = new Map<string, Fn[]>();
  private readonly traitFns = new Map<string, Fn[]>();
  private readonly implConsts = new Map<string, Array<{ owner: Impl | Trait; n: ConstN }>>();
  private readonly traitImpls: Impl[] = [];
  /** A trait, or the last name of an outside one → its impls. */
  private implsOf: Map<Trait | string, Impl[]> | null = null;
  private readonly packages = new Map<string, Package | null>();
  private readonly known: Set<string>;
  /** The module each file is, where first placed. */
  private readonly scopes = new Map<string, Scope>();
  private readonly macros = new Map<string, Macro[]>();
  private prelude: Scope | null = null;

  constructor(private readonly context: ResolutionContext, private readonly read = new RustSyntax()) {
    read.renew(context);
    const all = context.getAllFiles().filter((f) => f.endsWith('.rs'));
    this.known = new Set(all);
    stdSyntax ??= parseRustFile(RUST_STD_LIBRARY);
    this.std = { name: 'std', std: true, root: null, externs: new Map() };
    this.files.set('', { path: '', syntax: stdSyntax, bodies: [], blocks: new Map(), placed: true });
    this.std.root = this.module(this.std, '', 'std', null, stdSyntax.items, '', 0, true);
    const prelude = this.std.root.types.get('prelude')?.[0];
    this.prelude = prelude?.k === 'mod' ? prelude.scope : null;
    for (const f of all) this.readMacros(f);
    this.readCrates(all);
  }

  // ── macros ──

  private readMacros(p: string): void {
    const file = this.file(p);
    if (!file) return;
    const read = (items: readonly Item[]): void => {
      for (const it of items) {
        if (it.k === 'macro') {
          const macro: Macro = { file: p, at: it.at, pkg: this.packageOf(dirOf(p))?.dir ?? '', range: it.rules };
          const named = this.macros.get(it.name);
          if (named) named.push(macro); else this.macros.set(it.name, [macro]);
        } else if (it.k === 'mod' || it.k === 'invoke') { if (it.items) read(it.items); }
      }
    };
    read(file.syntax.items);
    for (const b of file.syntax.blocks.values()) read(b.items);
  }

  /** The macro a name means in a file: the last before the call, else one of the package, else any. */
  private macroNamed(name: string, file: string, at: number): Macro | null {
    const all = this.macros.get(name);
    if (!all) return null;
    const here = all.filter((m) => m.file === file);
    if (here.length > 0) return here.filter((m) => m.at < at).pop() ?? here[0]!;
    const pkg = this.packageOf(dirOf(file))?.dir ?? '';
    return all.find((m) => m.pkg === pkg) ?? all[0]!;
  }

  /**
   * What a macro of the project's writes in place of a call in `file`, or
   * null. `text`: where the call's arguments stand; `own`: only if the file
   * itself declares it.
   */
  expand(name: string, file: string, at: number, text: string, args: readonly [number, number], own = false): ReturnType<typeof expandMacro> {
    const macro = this.macroNamed(name, file, at);
    if (!macro || (own && macro.file !== file)) return null;
    if (macro.rules === undefined) macro.rules = readMacroRules(this.context.readFile(macro.file) ?? '', macro.range);
    if (!macro.rules) return null;
    const pkg = this.packageOf(dirOf(file));
    const near = (pkg?.dir ?? '') === macro.pkg;
    return expandMacro(macro.rules, text, args, near ? 'crate' : this.packages.get(macro.pkg)?.name ?? 'crate');
  }

  /**
   * Items, with each macro call among them replaced by what it writes. A
   * function the call was handed whole is the one in the file; one the macro
   * words itself has no place there, and is at -1.
   */
  private written(items: readonly Item[], file: string, text: () => string | null, depth = 0, budget = { left: 3000 }): readonly Item[] {
    if (!items.some((it) => it.k === 'invoke')) return items;
    const out: Item[] = [];
    for (const it of items) {
      if (it.k !== 'invoke') { out.push(it); continue; }
      const src = depth >= MAX_EXPANSIONS || budget.left <= 0 ? null : text();
      const got = src === null ? null : this.writtenBy(it, file, src, depth, budget);
      out.push(...(got ?? this.written(it.items, file, text, depth, budget)));
    }
    return out;
  }

  private writtenBy(call: InvokeN, file: string, text: string, depth: number, budget: { left: number }): readonly Item[] | null {
    const written = this.expand(call.name, file, call.at, text, call.args);
    if (!written) return null;
    const items = this.written(parseRustFile(written.text, this.read.names).items, file, () => written.text, depth + 1, budget);
    budget.left -= items.length;
    const range = (r: readonly [number, number] | undefined): [number, number] | undefined => {
      if (!r || r[0] < 0) return undefined;
      const from = written.origin(r[0]);
      return from >= 0 && written.origin(r[1] - 1) === from + r[1] - 1 - r[0] ? [from, from + r[1] - r[0]] : undefined;
    };
    const place = (list: readonly Item[]): void => {
      for (const it of list) {
        it.at = it.at < 0 ? -1 : written.origin(it.at);
        if (it.k === 'fn') it.body = range(it.body);
        else if (it.k === 'const') it.init = range(it.init);
        else if (it.k === 'impl' || it.k === 'trait' || it.k === 'mod') place(it.items ?? []);
      }
    };
    place(items);
    return items;
  }

  // ── files, packages, crates ──

  private file(p: string): RustFile | null {
    const hit = this.files.get(p);
    if (hit) return hit;
    if (!this.known.has(p)) return null;
    const syntax = this.read.of(p, this.context);
    if (syntax === null) return null;
    const file: RustFile = { path: p, syntax, bodies: [], blocks: new Map(), placed: false };
    this.files.set(p, file);
    return file;
  }

  /** The package whose manifest is nearest above a directory. */
  private packageOf(dir: string): Package | null {
    for (let d = dir; ; d = dirOf(d)) {
      const own = this.packageAt(d);
      if (own) return own;
      if (d === '') return null;
    }
  }

  private packageAt(dir: string): Package | null {
    const hit = this.packages.get(dir);
    if (hit !== undefined) return hit;
    this.packages.set(dir, null);
    const manifest = dir === '' ? 'Cargo.toml' : `${dir}/Cargo.toml`;
    const text = this.context.readFile(manifest);
    const name = text ? parsePackageName(text) : null;
    if (!text || !name) return null;
    const pkg: Package = { dir, name: name.replace(/-/g, '_'), libName: (/^\[lib\][^[]*?^name\s*=\s*"([^"]+)"/ms.exec(text)?.[1] ?? name).replace(/-/g, '_'), manifest: text, macros: /^\s*proc-macro\s*=\s*true/m.test(text), lib: null, deps: new Map() };
    this.packages.set(dir, pkg);
    let shared: Map<string, ReturnType<typeof rustManifestDependencies>[number]> | null = null;
    let sharedDir = '';
    for (const dep of rustManifestDependencies(text)) {
      if (dep.kind === 'workspace') continue;
      let at = dep.path === undefined ? null : join(dir, dep.path);
      let of = dep.pkg;
      if (dep.workspace) {
        if (!shared) {
          shared = new Map();
          for (let d = dir; ; d = dirOf(d)) {
            const root = this.context.readFile(d === '' ? 'Cargo.toml' : `${d}/Cargo.toml`);
            if (root && /^\s*\[workspace/m.test(root)) {
              sharedDir = d;
              for (const w of rustManifestDependencies(root)) if (w.kind === 'workspace') shared.set(w.key, w);
              break;
            }
            if (d === '') break;
          }
        }
        const w = shared.get(dep.key);
        if (w) {
          if (w.path !== undefined) at = join(sharedDir, w.path);
          of = w.pkg;
        }
      }
      const had = pkg.deps.get(dep.key);
      if (!had || had.dev) pkg.deps.set(dep.key, { dir: at, pkg: of, dev: dep.kind === 'dev' });
    }
    return pkg;
  }

  private readCrates(all: string[]): void {
    const dirs = new Set(all.map(dirOf));
    for (const dir of dirs) this.packageOf(dir);
    const packages = [...this.packages.values()].filter((p): p is Package => p !== null).sort((a, b) => (a.dir < b.dir ? -1 : 1));
    const byName = new Map<string, Package>();
    for (const p of packages) if (!byName.has(p.name)) byName.set(p.name, p);
    const targets = new Map<Package, ReturnType<typeof parseTargetPaths>>();
    const rest: Array<[Package, string, boolean]> = [];
    const shared = new Map<Package, Array<Crate['externs']>>();
    const externs = (p: Package, lib: boolean): Crate['externs'] => {
      const both = shared.get(p) ?? [];
      shared.set(p, both);
      return (both[lib ? 1 : 0] ??= readExterns(p, lib));
    };
    const readExterns = (p: Package, lib: boolean): Crate['externs'] => {
      const out: Crate['externs'] = new Map();
      for (const s of STD_NAMES) out.set(s, () => this.std);
      if (!lib) out.set(p.libName, () => p.lib);
      for (const [key, dep] of p.deps) {
        const to = (dep.dir !== null ? this.packages.get(dep.dir) : null) ?? byName.get(dep.pkg);
        out.set(key, () => (to?.macros ? 'macros' : to?.lib ?? null));
      }
      // One of the workspace's that the manifest leaves out.
      for (const [name, to] of byName) if (!out.has(name) && name !== p.libName) out.set(name, () => (to.macros ? 'macros' : to.lib));
      return out;
    };
    for (const p of packages) {
      const t = parseTargetPaths(p.manifest);
      targets.set(p, t);
      const root = t.lib !== undefined ? join(p.dir, t.lib) : join(p.dir, 'src/lib.rs');
      if (!this.known.has(root)) continue;
      p.lib = { name: p.libName, std: false, root: null, externs: externs(p, true) };
      rest.push([p, root, true]);
    }
    const inTargets = new Map<string, Package>();
    for (const p of packages) {
      const t = targets.get(p)!;
      for (const r of [...t.bins, ...t.others]) inTargets.set(join(p.dir, r), p);
      for (const r of ['src/main.rs', 'build.rs']) inTargets.set(join(p.dir, r), p);
    }
    for (const f of all) {
      if (inTargets.has(f)) continue;
      const m = /^(?:(.*)\/)?(?:src\/bin|examples|tests|benches)\/(?:[^/]+\.rs|[^/]+\/main\.rs)$/.exec(f);
      const p = m ? this.packages.get(m[1] ?? '') : null;
      if (p) inTargets.set(f, p);
    }
    // Of the files that could be programs, one that another declares as its module comes after it, and is then no program.
    const parts = new Set<string>();
    for (const f of inTargets.keys()) {
      for (const it of this.file(f)?.syntax.items ?? []) if (it.k === 'mod' && !it.items) parts.add(join(dirOf(f), `${it.name}.rs`));
    }
    const roots = [...inTargets.keys()].filter((f) => this.known.has(f)).sort();
    for (const f of roots) if (!parts.has(f)) rest.push([inTargets.get(f)!, f, false]);
    for (const f of roots) if (parts.has(f)) rest.push([inTargets.get(f)!, f, false]);
    for (const [p, root, lib] of rest) {
      if (!lib && parts.has(root) && this.files.get(root)?.placed) continue;
      this.crate(root, lib ? p.lib! : { name: p.name, std: false, root: null, externs: externs(p, false) });
    }
    // A file no crate reaches, for a macro declares it or nothing does, is the
    // module its place says, below the files around it; else a crate of its own.
    const depth = (f: string): number => f.split('/').length - (/(?:^|\/)(?:mod|lib|main)\.rs$/.test(f) ? 1 : 0);
    for (const f of all.filter((x) => !this.files.get(x)?.placed).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))) {
      if (this.files.get(f)?.placed) continue;
      const p = this.packageOf(dirOf(f));
      if (p && f.startsWith(join(p.dir, 'src/')) && this.beside(f)) continue;
      const own: Crate = { name: p?.name ?? '', std: false, root: null, externs: p ? externs(p, false) : new Map(STD_NAMES.map((s) => [s, () => this.std])) };
      this.crate(f, own);
    }
    // A glob or a path through a crate that has no root yet reads nothing, so lookups start after this.
  }

  /** Place a file where its path says, if a module or a crate's root is there. */
  private beside(f: string): boolean {
    const own = f.endsWith('/mod.rs') ? dirOf(f) : f.slice(0, -3);
    const dir = dirOf(own);
    const up = [`${dir}.rs`, `${dir}/mod.rs`, `${dir}/lib.rs`, `${dir}/main.rs`].map((p) => this.scopes.get(p)).find((s) => s !== undefined);
    const file = this.file(f);
    if (!up || !file) return false;
    const name = own.slice(dir.length + 1);
    const scope = this.module(up.crate, f, name, up, file.syntax.items, own, 1, this.place(file));
    if (!up.types.has(name)) up.types.set(name, [{ k: 'mod', scope }]);
    return true;
  }

  private crate(root: string, crate: Crate): void {
    const file = this.file(root);
    if (file) crate.root = this.module(crate, root, 'crate', null, file.syntax.items, dirOf(root), 0, this.place(file));
  }

  /** Whether this is the first crate to hold the file, whose reading its bodies take. */
  private place(file: RustFile): boolean {
    if (file.placed) return false;
    file.placed = true;
    return true;
  }

  private scope(crate: Crate, file: string, name: string, up: Scope | null, outer: Scope | null): Scope {
    return { crate, file, name, up, outer, types: new Map(), values: new Map(), uses: new Map(), globs: [], anonymous: [], memo: new Map() };
  }

  /** `dir`: where the files of the modules it declares are. */
  private module(crate: Crate, file: string, name: string, up: Scope | null, items: readonly Item[], dir: string, depth: number, first: boolean): Scope {
    const scope = this.scope(crate, file, name, up, null);
    // (An inline module is no file's.)
    if (!up || up.file !== file) { if (!this.scopes.has(file)) this.scopes.set(file, scope); }
    this.declare(scope, items, dir, depth, first);
    return scope;
  }

  private declare(scope: Scope, items: readonly Item[], dir: string, depth: number, first: boolean): void {
    const { crate, file } = scope;
    const syntax = this.files.get(file)!;
    const std = crate.std;
    // Read again for the macro calls alone: most files have none.
    let src: string | null | undefined;
    const text = (): string | null => (src === undefined ? (src = std ? null : this.context.readFile(file)) : src);
    items = this.written(items, file, text);
    const put = (map: Map<string, Def[]>, name: string, def: Def, off?: boolean): void => {
      const list = map.get(name);
      if (!list) map.set(name, [def]);
      // What a `cfg` leaves out on this kind of host stands behind what it doesn't.
      else if (off) list.push(def);
      else {
        const at = list.findIndex((d) => offOf(d));
        if (at < 0) list.push(def); else list.splice(at, 0, def);
      }
    };
    const body = (fn: Fn | null, value: Const | null, range: readonly [number, number] | undefined, owner: Impl | Trait | null): void => {
      if (!first || !range || std) return;
      syntax.bodies.push({ from: range[0], to: range[1], fn, value, scope, owner });
    };
    const members = (owner: Impl | Trait, list: readonly Item[]): void => {
      for (const it of this.written(list, file, text)) {
        if (it.k === 'fn') {
          const fn: Fn = { e: 'fn', n: it, scope, file, std, owner };
          if (!owner.fns.has(it.name) || !it.cfgOff) owner.fns.set(it.name, fn);
          const index = owner.e === 'trait' ? this.traitFns : this.implFns;
          const named = index.get(it.name);
          if (named) named.push(fn); else index.set(it.name, [fn]);
          body(fn, null, it.body, owner);
        } else if (it.k === 'alias') {
          if (owner.types === NO_TYPES) owner.types = new Map();
          owner.types.set(it.name, it);
        }
        else if (it.k === 'const') {
          const named = this.implConsts.get(it.name);
          if (named) named.push({ owner, n: it }); else this.implConsts.set(it.name, [{ owner, n: it }]);
          body(null, { e: 'const', n: it, scope, file, std }, it.init, owner);
        }
      }
    };
    for (const it of items) {
      switch (it.k) {
        case 'fn': {
          const fn: Fn = { e: 'fn', n: it, scope, file, std, owner: null };
          put(scope.values, it.name, { k: 'fn', it: fn }, it.cfgOff);
          body(fn, null, it.body, null);
          break;
        }
        case 'adt': {
          const adt: Adt = { e: 'adt', n: it, scope, file, std };
          put(scope.types, it.name, { k: 'adt', it: adt }, it.cfgOff);
          if (it.kind === 'struct' && it.shape !== 'struct') put(scope.values, it.name, { k: 'adt', it: adt }, it.cfgOff);
          break;
        }
        case 'trait': {
          const trait: Trait = { e: 'trait', n: it, scope, file, std, fns: new Map(), types: new Map() };
          put(scope.types, it.name, { k: 'trait', it: trait }, it.cfgOff);
          members(trait, it.items);
          break;
        }
        case 'impl': {
          if (it.negative) break;
          const impl: Impl = { e: 'impl', n: it, scope, file, std, fns: new Map(), types: NO_TYPES };
          members(impl, it.items);
          if (it.trait) this.traitImpls.push(impl);
          break;
        }
        case 'alias': put(scope.types, it.name, { k: 'alias', it: { e: 'alias', n: it, scope, file, std } }, it.cfgOff); break;
        case 'const': {
          const c: Const = { e: 'const', n: it, scope, file, std };
          put(scope.values, it.name, { k: 'const', it: c }, it.cfgOff);
          body(null, c, it.init, null);
          break;
        }
        case 'extern':
          if (it.name === 'self') { crate.externs = new Map(crate.externs).set(it.local, () => crate); break; }
          scope.uses.set(it.local, [{ segs: [it.name], global: true, pub: it.pub }]); break;
        case 'use':
          for (const leaf of it.leaves) {
            if (leaf.glob) scope.globs.push({ segs: leaf.segs, global: leaf.global, pub: it.pub });
            else if (leaf.local === '_') scope.anonymous.push({ segs: leaf.segs, global: leaf.global, pub: it.pub });
            else {
              const use = { segs: leaf.segs, global: leaf.global, pub: it.pub };
              const list = scope.uses.get(leaf.local);
              if (!list) scope.uses.set(leaf.local, [use]);
              else if (it.cfgOff) list.push(use);
              else list.unshift(use);
            }
          }
          break;
        case 'mod': {
          if (depth > 64) break;
          if (it.items) {
            const inner = this.module(crate, file, it.name, scope, it.items, join(dir, it.name), depth + 1, first);
            put(scope.types, it.name, { k: 'mod', scope: inner, hidden: !it.pub }, it.cfgOff);
            break;
          }
          const own = it.paths.map((p) => join(dirOf(file), p));
          const plain = [join(dir, `${it.name}.rs`), join(dir, `${it.name}/mod.rs`)];
          for (const p of own.length > 0 ? [...own, ...(own.some((f) => this.known.has(f)) ? [] : plain)] : plain) {
            if (p === file) continue;
            const f = this.file(p);
            if (!f) continue;
            const owns = own.includes(p) || p.endsWith('/mod.rs') || p === 'mod.rs';
            const inner = this.module(crate, p, it.name, scope, f.syntax.items, owns ? dirOf(p) : p.slice(0, -3), depth + 1, this.place(f));
            put(scope.types, it.name, { k: 'mod', scope: inner, hidden: !it.pub }, it.cfgOff);
          }
          break;
        }
        default:
      }
    }
    if (!scope.outer && first) this.blocksOf(syntax, scope, items);
  }

  /** The scopes of the blocks that declare items, in the functions these items of a module hold. */
  private blocksOf(file: RustFile, module: Scope, items: readonly Item[]): void {
    if (file.syntax.blocks.size === 0) return;
    const ranges: Array<readonly [number, number]> = [];
    const gather = (list: readonly Item[]): void => {
      for (const it of list) {
        if (it.k === 'fn' && it.body) ranges.push(it.body);
        else if (it.k === 'const' && it.init) ranges.push(it.init);
        else if (it.k === 'impl' || it.k === 'trait') gather(it.items);
      }
    };
    gather(items);
    ranges.sort((a, b) => a[0] - b[0]);
    const within = (at: number): boolean => {
      let lo = 0;
      let hi = ranges.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ranges[mid]![0] <= at) lo = mid; else hi = mid - 1; }
      return ranges.length > 0 && ranges[lo]![0] <= at && at < ranges[lo]![1];
    };
    const made = new Map<BlockItems, Scope>();
    const make = (b: BlockItems): Scope => {
      const hit = made.get(b);
      if (hit) return hit;
      let parent = b.parent;
      while (parent && parent.items.length === 0) parent = parent.parent;
      const scope = this.scope(module.crate, module.file, '', module.up, parent ? make(parent) : module);
      scope.name = module.name;
      made.set(b, scope);
      file.blocks.set(b.open, scope);
      this.declare(scope, b.items, dirOf(module.file), 65, true);
      return scope;
    };
    for (const b of file.syntax.blocks.values()) if (b.items.length > 0 && within(b.open)) make(b);
  }

  /** The body a place in a file is in: the innermost. */
  bodyAt(file: RustFile, offset: number): Body | null {
    const list = file.bodies;
    if (!(file as { sorted?: boolean }).sorted) {
      list.sort((a, b) => a.from - b.from);
      (file as { sorted?: boolean }).sorted = true;
    }
    let lo = 0;
    let hi = list.length - 1;
    let at = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (list[mid]!.from <= offset) { at = mid; lo = mid + 1; } else hi = mid - 1; }
    for (; at >= 0; at--) {
      if (offset < list[at]!.to) return list[at]!;
      // A body that ends before this one's function starts holds nothing past it.
      if (at > 0 && list[at]!.from - list[at - 1]!.from > 2_000_000) break;
    }
    return null;
  }

  // ── names ──

  /** The module of a scope: itself, or the one around a block. */
  moduleOf(scope: Scope): Scope {
    let s = scope;
    while (s.outer) s = s.outer;
    return s;
  }

  /** What `name` means in `scope` by what it, or the scopes around it, declare or bring in. */
  lookup(scope: Scope, name: string, ns: Ns, busy: Lookup = new Lookup()): Def | null {
    for (let s: Scope | null = scope; s; s = s.outer) {
      const def = this.inScope(s, name, ns, busy, s);
      if (def) return def;
    }
    if (ns === 'type') {
      const ext = this.externCrate(scope.crate, name);
      if (ext) return ext;
    }
    const std = this.prelude && scope !== this.prelude ? this.inScope(this.prelude, name, ns, busy, this.prelude) : null;
    if (std || ns === 'value' || busy.open.size > 0 || !/^[A-Z]/.test(name)) return std;
    // A type no one here declares, where `*` brings in another crate's: one of those.
    const all = this.outsideGlob(this.moduleOf(scope)) ?? (scope.outer && this.outsideGlob(scope));
    return all && { k: 'ext', path: [...all, name], loose: true };
  }

  /** The path of another crate's module that a `*` in a module brings in, by way of others of the project's too. */
  private outsideGlob(scope: Scope): readonly string[] | null {
    if (scope.outside !== undefined) return scope.outside;
    scope.outside = null;
    for (const glob of scope.globs) {
      const of = this.usePath(scope, glob, 'type', new Lookup());
      const path = of?.k === 'ext' ? of.path : of?.k === 'mod' && !of.scope.crate.std ? this.outsideGlob(of.scope) : null;
      if (path) return (scope.outside = path);
    }
    return null;
  }

  /** Whether a block itself declares or brings in a value of the name. */
  declares(block: Scope, name: string): boolean {
    return (block.values.has(name) || block.uses.has(name)) && this.inScope(block, name, 'value', new Lookup(), block) !== null;
  }

  /**
   * Whether an impl's function calls its type's own function of its name:
   * `fn addr(&self) { Self::addr(self) }`, `fn len(&self) -> usize { self.len() }`.
   * With the arguments it was given the call would never end if it were to
   * itself, save that `&mut self` may have changed before it.
   */
  handsOn(fn: Fn): boolean {
    const own = fn.n as FnN & { handsOn?: boolean };
    if (own.handsOn === undefined) {
      const src = fn.n.body && !fn.std ? this.context.readFile(fn.file) : null;
      own.handsOn = src !== null && handedOn(fn.n, src.slice(fn.n.body![0], fn.n.body![1]));
    }
    return own.handsOn;
  }

  private externCrate(crate: Crate, name: string): Def | null {
    const to = crate.externs.get(name);
    if (!to) return crate.std && STD_NAMES.includes(name) ? { k: 'mod', scope: crate.root! } : null;
    const c = to();
    if (c === 'macros') return { k: 'ext', path: [name], macros: true };
    return c?.root ? { k: 'mod', scope: c.root } : { k: 'ext', path: [name] };
  }

  /** What a module or block itself declares, or brings in, under a name, as far as code in `from` may see it. */
  private inScope(scope: Scope, name: string, ns: Ns, busy: Lookup, from: Scope): Def | null {
    const inside = this.isWithin(from, scope);
    const own = (ns === 'type' ? scope.types : scope.values).get(name);
    if (own) {
      const seen = inside ? own[0]! : own.find((d) => isPublic(d)) ?? null;
      if (seen) return seen;
    }
    const key = `${ns}${inside ? ' ' : '*'}${name}`;
    const hit = scope.memo.get(key);
    if (hit !== undefined) return hit;
    const guard = `${scopeId(scope)} ${key}`;
    const waits = busy.open.get(guard) ?? busy.dead.get(guard)?.on;
    if (waits !== undefined) { busy.on = Math.min(busy.on, waits); return null; }
    const depth = busy.open.size;
    const outer = busy.on;
    const mark = busy.trail.length;
    busy.open.set(guard, depth);
    busy.on = Infinity;
    let found: Def | null = null;
    let other: Def | null = null;
    // (`pub use my_derive::Make` beside the trait `Make` that a `*` brings in.)
    let macro: Def | null = null;
    for (const use of scope.uses.get(name) ?? []) {
      if (!use.pub && !inside) continue;
      const named = this.usePath(scope, use, ns, busy);
      if (named?.k === 'ext') {
        // Another crate's: a type here, or a macro beside one of the project's.
        if (named.macros) macro ??= named; else other ??= named;
        continue;
      }
      found = named;
      if (found) break;
    }
    found ??= other;
    if (!found) {
      for (const glob of scope.globs) {
        if (!glob.pub && !inside) continue;
        const of = this.usePath(scope, glob, 'type', busy);
        if (!of) continue;
        if (of.k === 'mod') found = of.scope === scope ? null : this.inScope(of.scope, name, ns, busy, scope);
        else if (of.k === 'adt') found = variantOf(of.it, name);
        if (found) break;
      }
    }
    found ??= macro;
    busy.open.delete(guard);
    if (found || busy.on >= depth) {
      scope.memo.set(key, found);
      // What waited on this name alone has no answer either; where this one has, it is to be asked again.
      for (const at of busy.trail.splice(mark)) {
        const dead = busy.dead.get(at)!;
        if (!found) dead.scope.memo.set(dead.key, null);
        busy.dead.delete(at);
      }
    } else {
      // Nothing, but for a name still being looked up further out.
      busy.dead.set(guard, { scope, key, on: busy.on });
      busy.trail.push(guard);
    }
    busy.on = Math.min(outer, busy.on < depth ? busy.on : Infinity);
    return found;
  }

  /** Whether code in `from` is inside `scope`'s module, and so sees what is private to it. */
  private isWithin(from: Scope, scope: Scope): boolean {
    if (from === scope) return true;
    const of = this.moduleOf(scope);
    for (let m: Scope | null = this.moduleOf(from); m; m = m.up) if (m === of) return true;
    return false;
  }

  private usePath(scope: Scope, use: Use, ns: Ns, busy: Lookup): Def | null {
    return this.path(scope, use.segs, use.global, ns, busy);
  }

  /** What a path names, its last name in `ns`. Paths into types are followed as far as an enum's variants. */
  path(scope: Scope, segs: readonly string[], global: boolean, ns: Ns, busy: Lookup = new Lookup()): Def | null {
    if (segs.length === 0) return global ? null : { k: 'mod', scope: this.moduleOf(scope) };
    let at: Def | null = null;
    let i = 1;
    const first = segs[0]!;
    const last = segs.length === 1;
    if (global) at = this.externCrate(scope.crate, first) ?? { k: 'ext', path: [first] };
    else if (first === 'crate') at = scope.crate.root ? { k: 'mod', scope: scope.crate.root } : null;
    else if (first === 'self' || first === 'super') {
      let m: Scope | null = this.moduleOf(scope);
      if (first === 'super') m = m.up;
      while (m && segs[i] === 'super') { m = m.up; i++; }
      at = m ? { k: 'mod', scope: m } : null;
    } else {
      at = this.lookup(scope, first, last ? ns : 'type', busy);
      // Nothing of the project: a crate the manifests didn't say.
      if (!at && !last && busy.open.size > 0) at = { k: 'ext', path: [first], loose: true };
    }
    for (; at && i < segs.length; i++) at = this.step(at, segs[i]!, i === segs.length - 1 ? ns : 'type', busy, scope);
    return at;
  }

  private step(at: Def, name: string, ns: Ns, busy: Lookup, from: Scope): Def | null {
    if (at.k === 'mod') {
      const found = this.inScope(at.scope, name, ns, busy, from);
      if (found) return found;
      if (at.scope.crate.std) return { k: 'ext', path: ['std', name] };
      const all = ns === 'type' && /^[A-Z]/.test(name) && busy.on === Infinity ? this.outsideGlob(at.scope) : null;
      return all && { k: 'ext', path: [...all, name], loose: true };
    }
    if (at.k === 'ext') return { ...at, path: [...at.path, name] };
    if (at.k === 'adt') return variantOf(at.it, name);
    return null;
  }

  // ── members ──

  /** The methods named `name` that impl blocks declare. */
  methodsOfImpls(name: string): readonly Fn[] { return this.implFns.get(name) ?? []; }

  /** Whether std has a method of the name. */
  hasStdMethod(name: string): boolean {
    let names = this.stdMethods;
    if (!names) this.stdMethods = names = new Set([...this.implFns].filter(([, fns]) => fns.some((fn) => fn.std)).map(([n]) => n));
    return names.has(name);
  }
  private stdMethods: Set<string> | null = null;

  /** The methods named `name` that traits declare. */
  methodsOfTraits(name: string): readonly Fn[] { return this.traitFns.get(name) ?? []; }

  /** The associated constants named `name`. */
  constsNamed(name: string): ReadonlyArray<{ owner: Impl | Trait; n: ConstN }> { return this.implConsts.get(name) ?? []; }

  /** The trait an impl is of: the project's or std's, else its path. */
  traitOf(impl: Impl): Trait | string | null {
    if (impl.of !== undefined) return impl.of;
    return (impl.of = this.readTraitOf(impl));
  }

  private readTraitOf(impl: Impl): Trait | string | null {
    const at = impl.n.trait;
    if (!at) return null;
    const segs = at.segs.map((s) => s.name);
    const def = this.path(impl.scope, segs, at.global === true, 'type');
    return def?.k === 'trait' ? def.it : def?.k === 'ext' ? def.path.join('::') : segs.join('::');
  }

  /** The impls of a trait, or of an outside one by its path. */
  implsOfTrait(trait: Trait | string): readonly Impl[] {
    const key = (t: Trait | string): Trait | string => (typeof t === 'string' ? t.slice(t.lastIndexOf(':') + 1) : t);
    if (!this.implsOf) {
      this.implsOf = new Map();
      for (const impl of this.traitImpls) {
        const of = key(this.traitOf(impl)!);
        const list = this.implsOf.get(of);
        if (list) list.push(impl); else this.implsOf.set(of, [impl]);
      }
    }
    return this.implsOf.get(key(trait)) ?? [];
  }

  /** The traits whose methods a call in `scope` can use. */
  traitsInScope(scope: Scope): Set<Trait> {
    if (scope.traits) return scope.traits;
    const out = new Set<Trait>();
    scope.traits = out;
    const seen = new Set<Scope>();
    const gather = (s: Scope, depth: number): void => {
      if (seen.has(s) || depth > 12) return;
      seen.add(s);
      for (const t of (s.own ??= [...s.types.values()].flatMap((defs) => defs.flatMap((d) => (d.k === 'trait' ? [d.it] : []))))) out.add(t);
      for (const [name] of s.uses) {
        const d = this.inScope(s, name, 'type', new Lookup(), s);
        if (d?.k === 'trait') out.add(d.it);
      }
      for (const u of s.anonymous) {
        const d = this.usePath(s, u, 'type', new Lookup());
        if (d?.k === 'trait') out.add(d.it);
      }
      for (const g of s.globs) {
        const d = this.usePath(s, g, 'type', new Lookup());
        if (d?.k === 'mod') gather(d.scope, depth + 1);
      }
    };
    for (let s: Scope | null = scope; s; s = s.outer) gather(s, 0);
    if (this.prelude) gather(this.prelude, 0);
    return out;
  }

  /** A standard library item by its path. */
  stdItem(...segs: string[]): Def | null {
    return this.path(this.std.root!, segs, false, 'type');
  }
}

let scopeIds = 0;
const SCOPE_IDS = new WeakMap<Scope, number>();
function scopeId(s: Scope): number {
  let id = SCOPE_IDS.get(s);
  if (id === undefined) SCOPE_IDS.set(s, (id = ++scopeIds));
  return id;
}

function isPublic(d: Def): boolean {
  return d.k === 'mod' ? !d.hidden : d.k === 'ext' || d.it.n.pub;
}

function offOf(d: Def): boolean {
  return d.k === 'mod' || d.k === 'ext' ? false : d.it.n.cfgOff === true;
}

export function variantOf(adt: Adt, name: string): Def | null {
  const v = adt.n.kind === 'enum' ? adt.n.variants.find((x) => x.name === name) : undefined;
  return v ? { k: 'variant', it: adt, v } : null;
}

function handedOn(fn: FnN, body: string): boolean {
  const name = fn.name.replace(/\W/g, '');
  const path = String.raw`\b(?:Self|[A-Z]\w*)\s*::\s*${name}\s*\(\s*`;
  const names = fn.params.map((p) => (p.pat.k === 'bind' ? p.pat.name.replace(/\W/g, '') : null));
  const given = names.includes(null) ? null : String.raw`${names.join(String.raw`\s*,\s*`)}\s*,?\s*\)`;
  if (!fn.self) return given !== null && new RegExp(path + given).test(body);
  if (new RegExp(String.raw`${path}(?:&\s*(?:mut\s+)?)?\**self\b`).test(body)) return true;
  if (given === null) return false;
  const call = String.raw`\bself\s*\.\s*${name}\s*\(\s*${given}`;
  return new RegExp(fn.self.k === 'ref' && fn.self.mut ? String.raw`^\{\s*(?:return\s+)?${call}[\s;]*\}$` : call).test(body);
}
