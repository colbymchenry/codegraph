/**
 * What a project's Go files declare, as the compiler sees it: the packages (a
 * folder's files with one package clause, and its external test package as one
 * of its own), what each declares at its top, and what a name means in a file
 * through its imports. A package is read when something first asks about it.
 *
 * Of everything outside the project only the generic part of the standard
 * library is known (./std-library.ts): no other package can hand out a value
 * with a method of the project's but through an interface.
 */
import type { ResolutionContext } from '../types';
import { GO_BUILD_TARGETS, goFileConstraint, goUnreadFileDeclares } from '../name-matcher';
import { GO_STD_LIBRARY } from './std-library';
import { parseGoFile, parseGoHead, type Expr, type FileSyntax, type FuncHead, type FuncN, type TypeN, type ValueN } from './syntax';

/** A function, a method, or a method an interface asks for. */
export interface Func { n: FuncN; file: GoFile; /** The interface that asks for it. */ of?: Extract<Expr, { k: 'interface' }>; memo?: unknown }
export interface TypeDecl { n: TypeN; file: GoFile; /** What its names mean, when a function declares it. */ env?: unknown; memo?: unknown }
export interface Value { n: ValueN; /** Which of the line's names. */ i: number; file: GoFile; memo?: unknown }

export interface Package {
  /** Its folder, or a standard package's path. */
  dir: string;
  name: string;
  std: boolean;
  files: GoFile[];
  funcs: Map<string, Func[]>;
  types: Map<string, TypeDecl[]>;
  values: Map<string, Value[]>;
  /** `Type.method` → its declarations: one for each build target that has its own. */
  methods: Map<string, Func[]>;
}
export interface GoFile {
  path: string;
  pkg: Package;
  syntax: FileSyntax;
  /** A standard package's, which is in no file. */
  text?: string;
  imports?: Imports;
}
/** `outside`: a package that isn't the project's. `unread`: one that is, and has no file here, as code that a build generates. */
export type Import = Package | 'outside' | 'unread';
interface Imports { named: Map<string, Import>; dots: Import[]; /** An outside one whose name is only guessed from its path. */ guessed: boolean }

export const isTest = (p: string): boolean => p.endsWith('_test.go');
export const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const add = <V>(map: Map<string, V[]>, key: string, v: V): void => {
  const all = map.get(key);
  if (all) all.push(v); else map.set(key, [v]);
};

/** The names an outside package may have by its path: `yaml` for `gopkg.in/yaml.v3`, `chi` for `github.com/go-chi/chi/v5`. */
function namesOf(path: string): string[] {
  const parts = path.split('/');
  let last = parts.pop()!;
  const out = [last];
  if (/^v\d+$/.test(last) && parts.length > 0) out.push((last = parts.pop()!));
  const bare = last.replace(/\.v\d+$/, '');
  out.push(bare, bare.replace(/^go[-.]|[-.]go$/g, ''), bare.replace(/[-.]/g, ''), bare.replace(/[-.]/g, '_'), bare.slice(bare.search(/[-.]/) + 1), bare.replace(/[-.].*$/, ''));
  return out;
}

export class GoProject {
  /** Folder → its Go files. */
  private readonly dirs = new Map<string, string[]>();
  /** Folder → its packages by name. */
  private readonly packages = new Map<string, Map<string, Package>>();
  /** The folders whose tests are read too. */
  private readonly tested = new Set<string>();
  private readonly files = new Map<string, GoFile>();
  private readonly std = new Map<string, Package>();
  private readonly byPath = new Map<string, Import>();

  constructor(private readonly context: ResolutionContext) {
    for (const f of context.getAllFiles()) if (f.endsWith('.go')) add(this.dirs, dirOf(f), f);
  }

  file(path: string): GoFile | null {
    this.packagesIn(dirOf(path), isTest(path));
    return this.files.get(path) ?? null;
  }

  /** A folder's packages; its tests are read only for one of them, as nothing else sees what they declare. */
  private packagesIn(dir: string, tests: boolean): Map<string, Package> {
    let out = this.packages.get(dir);
    if (!out) {
      this.packages.set(dir, (out = new Map()));
      this.declareAll(dir, out, false);
    }
    if (tests && !this.tested.has(dir)) {
      this.tested.add(dir);
      this.declareAll(dir, out, true);
    }
    return out;
  }

  private declareAll(dir: string, out: Map<string, Package>, tests: boolean): void {
    for (const path of this.dirs.get(dir) ?? []) {
      const src = isTest(path) === tests ? this.context.readFile(path) : null;
      if (src === null) continue;
      const syntax = parseGoFile(src);
      let pkg = out.get(syntax.pkg);
      if (!pkg) out.set(syntax.pkg, (pkg = newPackage(dir, syntax.pkg, false)));
      const file: GoFile = { path, pkg, syntax };
      this.files.set(path, file);
      declare(pkg, file);
    }
    for (const pkg of out.values()) methodsByAlias(pkg);
  }

  /** The package an import path names in a file's module. */
  private imported(path: string, from: GoFile): Import {
    if (from.pkg.std) return this.stdPackage(path) ?? 'outside';
    const dir = this.context.getGoPackageDir?.(path, from.path);
    const key = `${path}\0${dir ?? ''}`;
    const hit = this.byPath.get(key);
    if (hit) return hit;
    let found: Import | null = dir == null ? null : this.libraryIn(dir === '.' ? '' : dir);
    if (!found && dir == null) {
      found = this.stdPackage(path);
      for (let d = dirOf(from.path); !found; d = dirOf(d)) {
        found = this.libraryIn(d === '' ? `vendor/${path}` : `${d}/vendor/${path}`);
        if (d === '') break;
      }
    }
    this.byPath.set(key, (found ??= dir == null ? 'outside' : 'unread'));
    return found;
  }

  /** What an import of a folder brings in: not its tests, nor a program that is run from a file of its own. */
  private libraryIn(dir: string): Package | null {
    if (!this.dirs.has(dir)) return null;
    let best: Package | null = null;
    for (const p of this.packagesIn(dir, false).values()) {
      if (p.name === '' || p.files.every((f) => isTest(f.path))) continue;
      if (!best || (best.name === 'main' && p.name !== 'main') || (p.name !== 'main' && p.files.length > best.files.length)) best = p;
    }
    return best;
  }

  private stdPackage(path: string): Package | null {
    if (path === 'golang.org/x/exp/slices') path = 'slices';
    const hit = this.std.get(path);
    if (hit) return hit;
    const source = GO_STD_LIBRARY.find(([p]) => p === path)?.[1];
    if (!source) return null;
    const syntax = parseGoFile(source);
    const pkg = newPackage(path, syntax.pkg, true);
    this.std.set(path, pkg);
    declare(pkg, { path: '', pkg, syntax, text: source });
    return pkg;
  }

  textOf(file: GoFile): string | null {
    return file.text ?? this.context.readFile(file.path);
  }

  /** What a function is declared with. */
  headOf(fn: Func): FuncHead {
    const src = this.textOf(fn.file);
    return (src !== null && parseGoHead(src, fn.n.at)) || { recv: null, sig: { typeParams: [], params: [], variadic: false, results: [] } };
  }

  private importsOf(file: GoFile): Imports {
    if (file.imports) return file.imports;
    const out: Imports = (file.imports = { named: new Map(), dots: [], guessed: false });
    for (const imp of file.syntax.imports) {
      if (imp.name === '_') continue;
      const to = imp.path === 'C' ? 'outside' : this.imported(imp.path, file);
      if (imp.name === '.') out.dots.push(to);
      else if (imp.name !== null) out.named.set(imp.name, to);
      else if (typeof to !== 'string') out.named.set(to.name, to);
      else {
        for (const name of namesOf(imp.path)) if (!out.named.has(name)) out.named.set(name, to);
        // The standard library names its packages by their paths.
        if (imp.path.split('/')[0]!.includes('.')) out.guessed = true;
      }
    }
    return out;
  }

  /** The package a name stands for before a `.`; null when it is none that the file imports. */
  importNamed(name: string, file: GoFile): Import | null {
    const imports = this.importsOf(file);
    return imports.named.get(name) ?? null;
  }

  /** Whether a name that nothing declares may be that of an outside package. */
  mayBePackage(file: GoFile): boolean {
    return this.importsOf(file).guessed;
  }

  /** Whether a name is that of a package of the standard library. */
  isStandard(name: string, file: GoFile): boolean {
    return file.syntax.imports.some((i) => !i.path.split('/')[0]!.includes('.') && (i.name === name || (i.name === null && namesOf(i.path).includes(name))));
  }

  dotImports(file: GoFile): Import[] {
    return this.importsOf(file).dots;
  }

  /** Whether a type declares a method in a file the index couldn't read, and no node stands for it. */
  declaredUnread(d: TypeDecl, method: string): boolean {
    return !d.file.pkg.std && goUnreadFileDeclares(d.n.name, method, d.file.pkg.dir || '.', this.context);
  }

  /**
   * Of the declarations a package has of one name, the one that `from` is
   * built with: its own file's, else that of the most usual target both are
   * built for.
   */
  built<D extends { file: GoFile }>(all: readonly D[] | undefined, from: GoFile): D | undefined {
    if (!all || all.length < 2) return all?.[0];
    const own = all.find((d) => d.file === from);
    if (own) return own;
    const mine = goFileConstraint(from.path, this.context);
    for (const t of GO_BUILD_TARGETS) {
      if (mine && !mine(t)) continue;
      const hit = all.find((d) => goFileConstraint(d.file.path, this.context)?.(t) ?? true);
      if (hit) return hit;
    }
    return all[0];
  }
}

function newPackage(dir: string, name: string, std: boolean): Package {
  return { dir, name, std, files: [], funcs: new Map(), types: new Map(), values: new Map(), methods: new Map() };
}

function declare(pkg: Package, file: GoFile): void {
  pkg.files.push(file);
  for (const n of file.syntax.funcs) {
    const fn: Func = { n, file };
    if (n.recv === null) add(pkg.funcs, n.name, fn);
    else add(pkg.methods, `${n.recv}.${n.name}`, fn);
  }
  for (const n of file.syntax.types) add(pkg.types, n.name, { n, file });
  for (const n of file.syntax.values) n.names.forEach((name, i) => { if (name !== '_') add(pkg.values, name, { n, i, file }); });
}

/** `type Config = SDConfig` and `func (c *Config) Name()`: the method is SDConfig's. */
function methodsByAlias(pkg: Package): void {
  for (const [name, [d]] of pkg.types) {
    let to = d!;
    for (let i = 0; i < 8 && to.n.alias && to.n.t.k === 'id'; i++) to = pkg.types.get(to.n.t.name)?.[0] ?? to;
    if (to === d || to.n.alias) continue;
    for (const [key, fns] of [...pkg.methods]) {
      if (!key.startsWith(`${name}.`)) continue;
      const own = `${to.n.name}${key.slice(name.length)}`;
      for (const fn of fns) if (!pkg.methods.get(own)?.includes(fn)) add(pkg.methods, own, fn);
    }
  }
}
