/**
 * What a Rust project's files declare, and what a path means in one of its
 * modules (src/resolution/rust/project.ts): crates from their manifests,
 * modules from `mod` and `#[path]`, names through `use`, and the items that
 * the project's own macros write.
 */
import { describe, expect, it } from 'vitest';
import { RustProject, RustSyntax, type Def, type Scope } from '../src/resolution/rust/project';
import type { ResolutionContext } from '../src/resolution/types';

const manifest = (name: string, rest = ''): string => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`;

const contextOf = (files: Record<string, string>): ResolutionContext => ({
  readFile: (p: string) => files[p] ?? null,
  getAllFiles: () => Object.keys(files),
  getFileHashes: () => new Map(Object.entries(files)),
}) as unknown as ResolutionContext;

/** The module of the project that a file is. */
function moduleIn(project: RustProject, file: string, name?: string): Scope {
  const body = project.files.get(file)!.bodies.find((b) => name === undefined || b.fn?.n.name === name)!;
  return project.moduleOf(body.scope);
}

/** `kind file name` of what a path means. */
function told(def: Def | null): string {
  if (!def) return 'nothing';
  if (def.k === 'ext') return `outside ${def.path.join('::')}`;
  if (def.k === 'mod') return `mod ${def.scope.name}`;
  return `${def.k} ${def.it.std ? 'std' : def.it.file} ${def.it.n.name}`;
}

const FILES = {
  'Cargo.toml': '[workspace]\nmembers = ["app", "store"]\n',
  'app/Cargo.toml': manifest('app', '[dependencies]\nkeep = { path = "../store", package = "store" }\nserde = "1"\n'),
  'app/src/main.rs': `mod parts;
#[path = "other/place.rs"]
mod moved;
use parts::*;
use keep::{Store, open as open_store};
use serde::Serialize;
fn main() {}
`,
  'app/src/parts/mod.rs': 'pub mod inner;\npub use self::inner::Deep as Renamed;\npub struct Part;\nfn here() {}\n',
  'app/src/parts/inner.rs': 'pub struct Deep;\nfn there() {}\n',
  'app/src/other/place.rs': 'pub fn moved_to() {}\n',
  'store/Cargo.toml': manifest('store'),
  'store/src/lib.rs': `macro_rules! wrapped { ($($it:item)*) => { $($it)* }; }
macro_rules! id { ($name:ident) => { pub struct $name(u64); impl $name { pub fn get(&self) -> u64 { self.0 } } }; }
pub struct Store;
wrapped! { pub fn open() -> Store { Store } }
id!(Key);
fn keep() {}
`,
};

describe('what a path means in a Rust project', () => {
  const project = new RustProject(contextOf(FILES));
  const means = (file: string, path: string, ns: 'type' | 'value' = 'type'): string => told(project.path(moduleIn(project, file), path.split('::'), false, ns));

  it('follows modules, `use`, renames and globs', () => {
    expect(means('app/src/main.rs', 'Part')).toBe('adt app/src/parts/mod.rs Part');
    expect(means('app/src/main.rs', 'Renamed')).toBe('adt app/src/parts/inner.rs Deep');
    expect(means('app/src/main.rs', 'inner')).toBe('mod inner');
    expect(means('app/src/main.rs', 'moved::moved_to', 'value')).toBe('fn app/src/other/place.rs moved_to');
    expect(means('app/src/parts/inner.rs', 'super::Part')).toBe('adt app/src/parts/mod.rs Part');
    expect(means('app/src/parts/inner.rs', 'Part')).toBe('nothing');
  });

  it('goes from one crate to another by the name its manifest gives it', () => {
    expect(means('app/src/main.rs', 'Store')).toBe('adt store/src/lib.rs Store');
    expect(means('app/src/parts/mod.rs', 'keep::Store')).toBe('adt store/src/lib.rs Store');
    expect(means('store/src/lib.rs', 'keep', 'value')).toBe('fn store/src/lib.rs keep');
  });

  it('knows std\'s names and other crates\'', () => {
    expect(means('app/src/main.rs', 'Vec')).toBe('adt std Vec');
    expect(means('app/src/main.rs', 'Serialize')).toBe('outside serde::Serialize');
  });

  it('reads the items that a macro of the project writes', () => {
    expect(means('app/src/main.rs', 'open_store', 'value')).toBe('fn store/src/lib.rs open');
    expect(means('store/src/lib.rs', 'Key')).toBe('adt store/src/lib.rs Key');
    // A function it was handed is the one in the file; one it words itself has no place there.
    const at = (name: string): number => project.methodsOfImpls(name).find((fn) => !fn.std)!.n.at;
    expect(at('get')).toBe(-1);
    const open = project.path(moduleIn(project, 'store/src/lib.rs'), ['open'], false, 'value');
    expect(open?.k === 'fn' && FILES['store/src/lib.rs'].slice(open.it.n.at)).toMatch(/^(pub )?fn open/);
  });
});

describe('reading a Rust project again', () => {
  it('reads only the files whose text has changed', () => {
    const files: Record<string, string> = { ...FILES };
    const read = new RustSyntax();
    const first = new RustProject(contextOf(files), read);
    files['app/src/parts/inner.rs'] = 'pub struct Deep;\npub struct Added;\nfn there() {}\n';
    const second = new RustProject(contextOf(files), read);
    const same = (f: string): boolean => first.files.get(f)!.syntax === second.files.get(f)!.syntax;
    expect(same('app/src/main.rs')).toBe(true);
    expect(same('app/src/parts/inner.rs')).toBe(false);
    expect(told(second.path(moduleIn(second, 'app/src/parts/inner.rs'), ['Added'], false, 'type'))).toBe('adt app/src/parts/inner.rs Added');
  });
});
