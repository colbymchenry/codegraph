/**
 * A Dart project's declarations, read file by file as they are asked about:
 * what a name means in a file (its library's own declarations, then what its
 * imports let through, then the SDK's), and which body an offset is in.
 */
import type { ResolutionContext } from '../types';
import { dartNamespace, type DartNamespace } from '../dart-libraries';
import { DART_PACKAGE_LIBRARIES, DART_SDK_LIBRARY } from './sdk-library';
import { parseDartFile, type AliasDecl, type FnDecl, type Member, type TypeDecl, type VarDecl } from './syntax';

/** A class, mixin, enum, extension or extension type. */
export interface Cls {
  readonly d: TypeDecl;
  readonly file: DartFile;
  /** Members by name: those of its values, and those of itself (static members and constructors). */
  readonly inst: ReadonlyMap<string, readonly Entry[]>;
  readonly own: ReadonlyMap<string, readonly Entry[]>;
}
export interface Fn { readonly k: 'fn'; readonly n: FnDecl; readonly file: DartFile; readonly cls: Cls | null }
export interface Var { readonly k: 'var'; readonly n: VarDecl; readonly file: DartFile; readonly cls: Cls | null }
export type Entry = Fn | Var;
export interface Alias { readonly k: 'alias'; readonly d: AliasDecl; readonly file: DartFile }
export type Entity = Entry | Alias | { readonly k: 'type'; readonly cls: Cls };

export interface DartFile {
  readonly path: string;
  /** The SDK's or another package's, known by signatures alone. */
  readonly outside: boolean;
  readonly names: ReadonlyMap<string, readonly Entity[]>;
  readonly extensions: readonly Cls[];
  readonly bodies: readonly Body[];
  readonly lineStarts: Int32Array;
}

/** A stretch of code that is read at once: a function's, a variable's initializer, an enum constant's arguments. */
export interface Body { readonly from: number; readonly to: number; readonly of: Entry | null; readonly cls: Cls | null; readonly file: DartFile }

/** Not of the project: a name of the SDK or of a package that is not in it. */
export const OUTSIDE = 'outside';

interface Scope {
  readonly space: DartNamespace;
  readonly names: Map<string, Entity[] | typeof OUTSIDE | undefined>;
  readonly imported: Map<string, ReadonlyMap<string, (name: string) => boolean> | null>;
  extensions: ReadonlyMap<string, readonly Cls[]> | null;
}

const SDK = 'dart:';

export class DartProject {
  private readonly files = new Map<string, DartFile | null>();
  private readonly scopes = new Map<string, Scope>();
  /** The files read so far that declare a name. */
  private readonly declaring = new Map<string, DartFile[]>();
  private readonly stubs = new Map<string, DartFile>();

  constructor(private readonly context: ResolutionContext) {}

  file(path: string): DartFile | null {
    const hit = this.files.get(path);
    if (hit !== undefined) return hit;
    const src = this.context.readFile(path);
    const file = src === null ? null : this.read(path, src, false);
    this.files.set(path, file);
    if (file) {
      for (const name of file.names.keys()) {
        const list = this.declaring.get(name);
        if (list) list.push(file); else this.declaring.set(name, [file]);
      }
    }
    return file;
  }

  get sdk(): DartFile { return this.stub(SDK, DART_SDK_LIBRARY); }

  private stub(path: string, source: string): DartFile {
    let f = this.stubs.get(path);
    if (!f) this.stubs.set(path, (f = this.read(path, source, true)));
    return f;
  }

  private read(path: string, src: string, outside: boolean): DartFile {
    const syntax = parseDartFile(src);
    const names = new Map<string, Entity[]>();
    const extensions: Cls[] = [];
    const bodies: Body[] = [];
    const file: DartFile = { path, outside, names, extensions, bodies, lineStarts: syntax.lineStarts };
    const add = (name: string, e: Entity): void => {
      const list = names.get(name);
      if (list) list.push(e); else names.set(name, [e]);
    };
    const entry = (m: Member, cls: Cls | null): Entry => {
      const e: Entry = m.k === 'fn' ? { k: 'fn', n: m, file, cls } : { k: 'var', n: m, file, cls };
      const range = m.k === 'fn' ? m.body : m.init;
      if (range && !outside) bodies.push({ from: range[0], to: range[1], of: e, cls, file });
      return e;
    };
    for (const d of syntax.decls) {
      if (d.k === 'fn' || d.k === 'var') { add(d.name, entry(d, null)); continue; }
      if (d.k === 'alias') { add(d.name, { k: 'alias', d, file }); continue; }
      const inst = new Map<string, Entry[]>();
      const own = new Map<string, Entry[]>();
      const cls: Cls = { d, file, inst, own };
      for (const m of d.members) {
        const into = m.static ? own : inst;
        const list = into.get(m.name);
        const e = entry(m, cls);
        if (list) list.push(e); else into.set(m.name, [e]);
      }
      for (const c of d.constants) if (c.args && !outside) bodies.push({ from: c.args[0], to: c.args[1], of: null, cls, file });
      if (d.k === 'extension') extensions.push(cls);
      if (d.name !== '') add(d.name, { k: 'type', cls });
    }
    bodies.sort((a, b) => a.from - b.from);
    return file;
  }

  bodyAt(file: DartFile, offset: number): Body | null {
    let lo = 0;
    let hi = file.bodies.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (file.bodies[mid]!.from <= offset) lo = mid; else hi = mid - 1;
    }
    const b = file.bodies[lo];
    return b && b.from <= offset && offset < b.to ? b : null;
  }

  private scope(path: string): Scope {
    let s = this.scopes.get(path);
    if (!s) this.scopes.set(path, (s = { space: dartNamespace(path, this.context), names: new Map(), imported: new Map(), extensions: null }));
    return s;
  }

  private imported(s: Scope, prefix: string): ReadonlyMap<string, (name: string) => boolean> | null {
    let m = s.imported.get(prefix);
    if (m === undefined) {
      const from = s.space.from(prefix);
      m = from && new Map(from);
      if (m) for (const path of m.keys()) this.file(path);
      s.imported.set(prefix, m);
    }
    return m;
  }

  inLibraryOf(file: DartFile, other: DartFile): boolean {
    return file === other || (!file.outside && !other.outside && this.scope(file.path).space.own.has(other.path));
  }

  isPrefix(file: DartFile, name: string): boolean {
    return !file.outside && name !== '' && this.imported(this.scope(file.path), name) !== null;
  }

  /**
   * What `name`, or `prefix.name`, means in `file`: the declarations (a getter
   * and its setter are two), OUTSIDE, or undefined where that can't be told.
   */
  lookup(file: DartFile, prefix: string, name: string): Entity[] | typeof OUTSIDE | undefined {
    if (file.outside) return (file.names.get(name) ?? this.sdk.names.get(name)) as Entity[] | undefined ?? OUTSIDE;
    const s = this.scope(file.path);
    const key = prefix === '' ? name : `${prefix}.${name}`;
    if (s.names.has(key)) return s.names.get(key);
    const found = this.find(s, prefix, name);
    s.names.set(key, found);
    return found;
  }

  private find(s: Scope, prefix: string, name: string): Entity[] | typeof OUTSIDE | undefined {
    if (prefix === '') {
      const own: Entity[] = [];
      for (const path of s.space.own) own.push(...(this.file(path)?.names.get(name) ?? []));
      if (own.length > 0) return own;
    }
    const imported = this.imported(s, prefix);
    if (!imported) return undefined;
    const declaring = this.declaring.get(name);
    if (declaring) {
      // Of two files that declare it, the one that is imported first: a
      // conditional import's default comes before what may replace it.
      const from = declaring.length === 1 ? (imported.get(declaring[0]!.path)?.(name) ? declaring[0] : undefined)
        : this.first(imported, name, new Map(declaring.map((f) => [f.path, f])));
      if (from) return from.names.get(name) as Entity[];
    }
    for (const f of this.stubsOf(s)) {
      const hit = f.names.get(name);
      if (hit) return hit as Entity[];
    }
    if (s.space.whole) return OUTSIDE;
    // A generated part is missing: it may declare the name, unless nothing in the project is called that and it reads as a type's.
    return /^[A-Z]/.test(name) && !this.declaring.has(name) && this.context.getNodesByName(name).length === 0 ? OUTSIDE : undefined;
  }

  private first(imported: ReadonlyMap<string, (name: string) => boolean>, name: string, among: ReadonlyMap<string, DartFile>): DartFile | undefined {
    for (const [path, lets] of imported) { const f = among.get(path); if (f && lets(name)) return f; }
    return undefined;
  }

  private stubsOf(s: Scope): DartFile[] {
    const out = [this.sdk];
    DART_PACKAGE_LIBRARIES.forEach(([uris, source], i) => {
      for (const uri of s.space.foreign) if (uris.some((u) => uri.startsWith(u))) { out.push(this.stub(`package:${i}`, source)); return; }
    });
    return out;
  }

  /** The extensions in reach of `file` that have a member `name`. */
  extensionsWith(file: DartFile, name: string): readonly Cls[] {
    if (file.outside) return [];
    const s = this.scope(file.path);
    if (!s.extensions) {
      const by = new Map<string, Cls[]>();
      const add = (x: Cls): void => {
        for (const n of x.inst.keys()) {
          const list = by.get(n);
          if (!list) by.set(n, [x]); else if (!list.includes(x)) list.push(x);
        }
      };
      for (const path of s.space.own) for (const x of this.file(path)?.extensions ?? []) add(x);
      for (const prefix of s.space.prefixes) {
        for (const [path, lets] of this.imported(s, prefix) ?? []) {
          for (const x of this.file(path)?.extensions ?? []) if (x.d.name !== '' && lets(x.d.name)) add(x);
        }
      }
      for (const f of this.stubsOf(s)) for (const x of f.extensions) add(x);
      s.extensions = by;
    }
    return s.extensions.get(name) ?? [];
  }
}
