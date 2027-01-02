/**
 * A Rattle project as the Rust project it is without its proofs.
 *
 * Rust's resolution rules know crates by `Cargo.toml`, modules by `.rs` files
 * and the code by its text. Rattle has the same crates, modules and code under
 * other names: `Rattle.json` or a Bazel `rattle_library`, `.rt` files, and
 * contracts between a signature and its body. So instead of teaching each rule
 * a second spelling, the resolver keeps a second view of the project, in which
 * `src/lib.rt` is `src/lib.rs` without its contracts, and resolves a Rattle
 * reference there by Rust's rules, whatever they are. Ids are the same in both
 * views, so what it finds is the Rattle symbol.
 *
 * The view holds the files of Rattle crates: every `.rt` file, and a `.rs`
 * file beside them (Rattle compiles both). A Rust crate's own files are not in
 * it, nor is Rattle in theirs: the two meet only through `extern` functions
 * (see ../resolution/rattle-foreign).
 */
import * as path from 'path';
import type { QueryBuilder } from '../db/queries';
import type { Language, Node } from '../types';
import { withoutContracts } from './spec-text';

/** The files the view is read from, as the resolver reads the project's. */
export interface ProjectFiles {
  all(): string[];
  read(filePath: string): string | null;
  exists(filePath: string): boolean;
}

/** A Rattle crate: where it is, what others call it, its root file and the crates it can name. */
export interface RattleCrate {
  name: string;
  /** Project-relative directory, '' for the project's own root. */
  dir: string;
  /** The root file as the project has it: `src/lib.rt`, or the `root` its manifest names. */
  root: string;
  /** Name → the directory of each crate it depends on. */
  deps: Map<string, string>;
}

const ROOT_FILES = ['src/lib.rt', 'src/main.rt', 'lib.rt', 'main.rt', 'src/lib.rs', 'src/main.rs'];

const join = (dir: string, rel: string): string => {
  const joined = path.posix.normalize(dir === '' ? rel : `${dir}/${rel}`).replace(/\/+$/, '');
  return joined === '.' ? '' : joined;
};
const parentOf = (file: string): string => {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
};

interface ManifestCrate { path?: string; root?: string; deps?: unknown }
interface Manifest { crates: Record<string, ManifestCrate>; packages: Record<string, { path?: string }> }

function parseManifest(text: string | null): Manifest | null {
  if (text === null) return null;
  try {
    const json = JSON.parse(text.replace(/^\uFEFF/, '')) as { crates?: unknown; packages?: unknown } | null;
    const table = (value: unknown): Record<string, never> =>
      (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, never>;
    return { crates: table(json?.crates), packages: table(json?.packages) };
  } catch {
    return null;
  }
}

interface BazelRule { name: string; root?: string; deps: string[] }

/** The `rattle_library(…)`, `rattle_binary(…)` and `rattle_test(…)` rules a BUILD file writes out. */
function parseBazel(text: string): BazelRule[] {
  const rules: BazelRule[] = [];
  const start = /^rattle_(?:library|binary|test)\s*\(/gm;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const close = text.indexOf('\n)', m.index);
    const line = text.indexOf('\n', m.index);
    const oneLine = text.slice(m.index, line < 0 ? text.length : line).trimEnd().endsWith(')');
    const body = text.slice(start.lastIndex, oneLine ? (line < 0 ? text.length : line) : close < 0 ? text.length : close);
    const value = (key: string): string | undefined => new RegExp(`\\b${key}\\s*=\\s*"([^"\\n]+)"`).exec(body)?.[1];
    const name = value('crate') ?? value('name');
    // `name = "blocks.proved"` is a proof of a crate, not one a path can name.
    if (!name || !/^[\w-]+$/.test(name)) continue;
    const deps = /\bdeps\s*=\s*\[([^\]]*)\]/.exec(body)?.[1] ?? '';
    rules.push({ name, root: value('root'), deps: [...deps.matchAll(/"([^"\n]+)"/g)].map((d) => d[1]!) });
  }
  return rules;
}

/** What a node of a Rattle file is that the same Rust code has no node for (see ../extraction/languages/rattle). */
function isRattleOnly(node: Node): boolean {
  return node.kind === 'module' || node.kind === 'field' ||
    (node.kind === 'type_alias' && !node.signature?.includes('=')) ||
    (node.decorators?.some((d) => d === 'ghost' || d === 'macro') ?? false);
}

export class RattleAsRust {
  /** The view's file for each project file in it, and back. */
  private readonly shown = new Map<string, string>();
  private readonly real = new Map<string, string>();
  private readonly foreign = new Set<string>();
  private readonly crateAt = new Map<string, RattleCrate>();
  private readonly nodes = new WeakMap<Node, Node>();
  /** The manifests the crates were read from, project-relative, there or not: a sync watches them. */
  readonly manifests = new Set<string>();

  /** Null when the project has no Rattle: nothing is then read or kept. */
  static of(files: ProjectFiles): RattleAsRust | null {
    const all = files.all();
    return all.some((file) => file.endsWith('.rt')) ? new RattleAsRust(files, all) : null;
  }

  private constructor(private readonly files: ProjectFiles, all: string[]) {
    this.readCrates(all);
    const rust = new Set<string>();
    for (const file of all) {
      if (file.endsWith('.rs')) {
        if (this.crateDirOf(file) !== null) {
          rust.add(file);
          this.show(file, file);
        } else this.foreign.add(file);
      }
    }
    for (const file of all) {
      if (!file.endsWith('.rt')) continue;
      const asRust = file.slice(0, -2) + 'rs';
      // Beside a `.rs` file of its name, the `.rt` file keeps its own, which no module path names.
      this.show(file, rust.has(asRust) ? file : asRust);
    }
  }

  private show(file: string, as: string): void {
    this.shown.set(file, as);
    this.real.set(as, file);
  }

  /** The project's Rattle crates. */
  crates(): Iterable<RattleCrate> {
    return this.crateAt.values();
  }

  /** The Rattle crate `filePath` (as the project has it) is in, or null. */
  crateOf(filePath: string): RattleCrate | null {
    const dir = this.crateDirOf(filePath);
    return dir === null ? null : this.crateAt.get(dir)!;
  }

  private crateDirOf(filePath: string): string | null {
    for (let dir = parentOf(filePath); ; dir = parentOf(dir)) {
      // A `.rs` file is its Cargo package's first, one beside a `Rattle.json` included.
      if (filePath.endsWith('.rs') && this.files.exists(join(dir, 'Cargo.toml'))) return null;
      if (this.crateAt.has(dir)) return dir;
      if (dir === '') return null;
    }
  }

  /** Whether a reference in `filePath` is resolved in the view. */
  holds(filePath: string): boolean {
    return this.shown.has(filePath);
  }

  /** The view's name for a project file, and the project's for one of the view's. */
  nameOf(filePath: string): string {
    return this.shown.get(filePath) ?? filePath;
  }

  // --- Crates ---

  private readCrates(all: string[]): void {
    const dirs = new Set<string>();
    for (const file of all) if (file.endsWith('.rt')) dirs.add(parentOf(file));
    const seen = new Set<string>();
    const named = new Map<string, Map<string, string>>(); // manifest dir → crate name → crate dir
    for (const start of dirs) {
      for (let dir = start; !seen.has(dir); dir = parentOf(dir)) {
        seen.add(dir);
        this.readManifest(dir, named);
        if (dir === '') break;
      }
    }
    for (const dir of dirs) {
      // A crate no manifest names: a folder with a root file.
      const at = /(?:^|\/)src$/.test(dir) ? parentOf(dir) : dir;
      if (this.crateAt.has(at) || this.crateAt.has(dir)) continue;
      const root = ROOT_FILES.slice(0, 4).map((file) => join(at, file)).find((file) => this.files.exists(file));
      if (root === undefined) continue;
      this.manifests.add(join(at, 'Rattle.json'));
      this.crateAt.set(at, { name: path.posix.basename(at).replace(/-/g, '_') || 'crate', dir: at, root, deps: new Map() });
    }
  }

  /** The Bazel workspace `dir` is in, which its `//` labels start from: the project's root, or a folder of it. */
  private bazelRootOf(dir: string): string {
    for (let at = dir; at !== ''; at = parentOf(at)) {
      if (['MODULE.bazel', 'WORKSPACE.bazel', 'WORKSPACE'].some((base) => this.files.exists(join(at, base)))) return at;
    }
    return '';
  }

  private rootIn(dir: string, named?: string): string | null {
    if (named !== undefined) return join(dir, named);
    const found = ROOT_FILES.map((file) => join(dir, file)).find((file) => this.files.exists(file));
    return found ?? null;
  }

  private readManifest(dir: string, named: Map<string, Map<string, string>>): Map<string, string> {
    const known = named.get(dir);
    if (known) return known;
    const own = new Map<string, string>();
    named.set(dir, own);
    const file = join(dir, 'Rattle.json');
    const manifest = this.files.exists(file) ? parseManifest(this.files.read(file)) : null;
    if (manifest) {
      this.manifests.add(file);
      const crates = Object.entries(manifest.crates).filter(([, crate]) => crate && typeof crate === 'object');
      for (const [name, crate] of crates) own.set(name, join(dir, typeof crate.path === 'string' ? crate.path : '.'));
      for (const [name, crate] of crates) {
        const at = own.get(name)!;
        const root = this.rootIn(at, typeof crate.root === 'string' ? crate.root : undefined);
        if (at.startsWith('../') || root === null || this.crateAt.has(at)) continue;
        const deps = new Map<string, string>();
        for (const dep of Array.isArray(crate.deps) ? crate.deps : []) {
          if (typeof dep !== 'string') continue;
          const packaged = manifest.packages[dep]?.path;
          const to = own.get(dep) ??
            (typeof packaged === 'string' && !join(dir, packaged).startsWith('../')
              ? this.readManifest(join(dir, packaged), named).get(dep) : undefined);
          if (to !== undefined) deps.set(dep, to);
        }
        this.crateAt.set(at, { name, dir: at, root, deps });
      }
      return own;
    }
    const build = ['BUILD.bazel', 'BUILD'].map((base) => join(dir, base)).find((name) => this.files.exists(name));
    const rules = build === undefined ? [] : parseBazel(this.files.read(build) ?? '');
    if (rules.length === 0) return own;
    this.manifests.add(build!);
    const placed = rules.map((rule) => {
      const root = this.rootIn(dir, rule.root);
      const at = root === null ? null : rule.root === undefined ? dir : parentOf(root).replace(/(?:^|\/)src$/, '');
      if (at !== null && !own.has(rule.name)) own.set(rule.name, at);
      return { rule, root, at };
    });
    for (const { rule, root, at } of placed) {
      if (root === null || at === null || this.crateAt.has(at)) continue;
      const deps = new Map<string, string>();
      for (const label of rule.deps) {
        // `:name` beside it, `//path/to:name`, `//path/to` for the rule named as its folder.
        const m = /^(?:@[\w.~-]*)?(?:\/\/([^:]*))?(?::(.+))?$/.exec(label);
        if (!m || (m[1] === undefined && m[2] === undefined)) continue;
        const target = m[2] ?? path.posix.basename(m[1]!);
        const to = (m[1] === undefined ? own : this.readManifest(join(this.bazelRootOf(dir), m[1] || '.'), named)).get(target);
        if (to !== undefined) deps.set(target, to);
      }
      this.crateAt.set(at, { name: rule.name, dir: at, root, deps });
    }
    return own;
  }

  /** The view's crate name → directory table, as a Cargo workspace's (see getCargoCrates). */
  cargoCrates(): Map<string, string> {
    const crates = new Map<string, string>();
    for (const crate of this.crateAt.values()) {
      // Two crates of one name (a program's two versions in a test tree) are both there; a path names the first.
      crates.set(crates.has(crate.name) ? `${crate.name} in ${crate.dir}` : crate.name, crate.dir);
    }
    return crates;
  }

  /** The `Cargo.toml` a crate would have. */
  private cargoToml(dir: string): string | null {
    const crate = this.crateAt.get(dir);
    if (!crate) return dir === '' ? '[workspace]\n' : null;
    const root = path.posix.relative(dir, this.nameOf(crate.root));
    const target = /(?:^|\/)main\.rs$/.test(root) ? `[[bin]]\nname = "${crate.name}"` : '[lib]';
    const deps = [...crate.deps].map(([name, to]) => `${name} = { path = "${path.posix.relative(dir, to) || '.'}" }`);
    return `[package]\nname = "${crate.name}"\n\n${target}\npath = "${root}"\n\n[dependencies]\n${deps.join('\n')}\n`;
  }

  // --- Files ---

  allFiles(files: string[]): string[] {
    return files.filter((file) => !this.foreign.has(file)).map((file) => this.nameOf(file));
  }

  exists(file: string): boolean {
    if (this.real.has(file)) return true;
    if (/(?:^|\/)Cargo\.toml$/.test(file)) return file === 'Cargo.toml' || this.crateAt.has(parentOf(file));
    return !file.endsWith('.rs') && this.files.exists(file);
  }

  read(file: string): string | null {
    const real = this.real.get(file);
    if (real !== undefined) {
      const source = this.files.read(real);
      return source === null ? null : withoutContracts(source);
    }
    if (/(?:^|\/)Cargo\.toml$/.test(file)) return this.cargoToml(parentOf(file));
    return file.endsWith('.rs') ? null : this.files.read(file);
  }

  // --- Nodes ---

  /** A node as the view has it: in its `.rs` file, as the Rust extractor would have made it. */
  node<N extends Node | null>(node: N): N {
    if (node === null || !this.shown.has(node.filePath)) return node;
    let as = this.nodes.get(node);
    if (!as) {
      const filePath = this.nameOf(node.filePath);
      as = { ...node, filePath, language: 'rust' as Language };
      if (node.language === 'rattle') {
        if (node.kind === 'constant') as.kind = 'variable';
        // Rust's graph gives these none, and a rule takes one that says so as private.
        if (as.kind === 'variable' || node.kind === 'trait' || node.kind === 'enum_member') delete as.visibility;
        if (node.kind === 'file') { as.name = path.posix.basename(filePath); as.qualifiedName = filePath; }
        delete as.isExported;
        delete as.isStatic;
      }
      this.nodes.set(node, as);
    }
    return as as N;
  }

  private sees(node: Node): boolean {
    return node.language === 'rattle' ? !isRattleOnly(node) : !this.foreign.has(node.filePath);
  }

  /** `queries` reading the view: what reads nodes sees them so, everything else is the same. */
  queries(queries: QueryBuilder): QueryBuilder {
    const nodes = (found: Node[]): Node[] => found.filter((n) => this.sees(n)).map((n) => this.node(n));
    const kinds = (kind: Node['kind']): Node['kind'][] => (kind === 'variable' ? ['variable', 'constant'] : [kind]);
    const ofKind = (node: Node, kind: Node['kind']): boolean => this.node(node).kind === kind;
    const real = (file: string): string | null => this.real.get(file) ?? (file.endsWith('.rs') ? null : file);
    const inFile = <T>(file: string, none: T, read: (file: string) => T): T => {
      const at = real(file);
      return at === null ? none : read(at);
    };
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const view = this;
    return Object.assign(Object.create(queries) as QueryBuilder, {
      getAllFilePaths: () => this.allFiles(queries.getAllFilePaths()),
      getFileByPath: (file: string) => inFile(file, null, (at) => queries.getFileByPath(at)),
      getNodeById: (id: string) => this.node(queries.getNodeById(id)),
      getNodesByFile: (file: string) => inFile(file, [], (at) => nodes(queries.getNodesByFile(at))),
      getNodesByFiles: (files: readonly string[]) =>
        nodes(queries.getNodesByFiles(files.map(real).filter((file): file is string => file !== null))),
      getNodesByFileAndName: (file: string, name: string) => inFile(file, [], (at) => nodes(queries.getNodesByFileAndName(at, name))),
      fileHasExportedNode: (file: string) => !this.real.has(file) && inFile(file, false, (at) => queries.fileHasExportedNode(at)),
      getExportedNodesByFile: (file: string) =>
        this.real.has(file) ? [] : inFile(file, [], (at) => queries.getExportedNodesByFile(at)),
      getNodesByName: (name: string) => nodes(queries.getNodesByName(name)),
      getNodesByLowerName: (name: string) => nodes(queries.getNodesByLowerName(name)),
      getNodesByQualifiedNameExact: (name: string) => nodes(queries.getNodesByQualifiedNameExact(name)),
      getNodesByKind: (kind: Node['kind']) =>
        nodes(kinds(kind).flatMap((k) => queries.getNodesByKind(k)).filter((n) => ofKind(n, kind))),
      *iterateNodesByKind(kind: Node['kind']) {
        for (const k of kinds(kind)) {
          for (const n of queries.iterateNodesByKind(k)) if (view.sees(n) && ofKind(n, kind)) yield view.node(n);
        }
      },
      getNodeNamesOfKinds: (language: Language, of: readonly Node['kind'][]) => language !== 'rust'
        ? queries.getNodeNamesOfKinds(language, of)
        : [...new Set([...queries.getNodeNamesOfKinds('rattle', [...new Set(of.flatMap(kinds))]), ...queries.getNodeNamesOfKinds('rust', of)])],
      getNodeNamesOfLanguageKinds: (language: Language, of: readonly Node['kind'][]) => language !== 'rust'
        ? queries.getNodeNamesOfLanguageKinds(language, of)
        : [...new Set([...queries.getNodeNamesOfLanguageKinds('rattle', [...new Set(of.flatMap(kinds))]), ...queries.getNodeNamesOfLanguageKinds('rust', of)])],
    } satisfies Partial<QueryBuilder>);
  }
}
