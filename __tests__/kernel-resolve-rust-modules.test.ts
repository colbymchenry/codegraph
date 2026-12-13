/**
 * Rust's module system, part one, in the native kernel
 * (docs/design/kernel-resolution.md, "Rust's module system, part one"): the leaves of
 * name-matcher.ts and cargo-workspace.ts (GLOB_CHARS, SKIP_DIRS, MAX_GLOB_WALK_DEPTH, getSection,
 * extractQuotedValues, getArrayValue, parseTargetPaths, addCrateAlias, cleanPath, rustModuleDir,
 * rustManifestDependencies, rustCrateDirOf, rustUseTreeBindings, rustCodeBraces, isRustMacroBrace,
 * rustBlockAt, rustJoin, rustParentDir, rustBraceDepth, rustHasInlineModules, rustAttributesBefore,
 * rustWalkKey, rustCfgChoice, rustEnumVariants, rustModuleName, rustWrittenBare,
 * parseRustImplHeader, declaresRustVariant, rustImplLineAt, isRustAssocBinding, rustQualifiedSelf),
 * each against the reference the test cuts out of the TypeScript sources, through
 * `debugResolveStep('json:rustModules', …)` (codegraph-kernel/src/resolve/rust_modules.rs).
 *
 * - Written cases: each parser and walker on the shapes the task names (empty input, CRLF,
 *   comments and strings that hold braces or `mod`, `#[path = "…"]`, `#[cfg(…)]` choices, workspace
 *   globs, every `[dependencies]` form, renamed dependencies, raw identifiers, non-ASCII text).
 * - Generated cases: at least 3,000 seeded inputs per step (scripts/resolve-rust-modules-lib.mjs).
 * - The memo rule: a memo keeps nothing across an epoch (the Rust unit test of `Memo`, run here
 *   through the kernel's `cargo test` only; nothing of it crosses to TypeScript).
 *
 * Skipped when no kernel is built (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 * The growth test is a time bound: it runs under a strict heavy ticket, not beside other jobs.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { getKernel } from '../src/extraction/kernel/loader';
// @ts-expect-error: an ES module script without types.
import * as L from '../scripts/resolve-rust-modules-lib.mjs';

const REPO = path.resolve(__dirname, '..');
// CODEGRAPH_RUST_MODULES_REFERENCE and CODEGRAPH_RUST_MODULES_CARGO_REFERENCE name other copies of the two sources,
// with one piece of the reference broken on purpose, to check that this file notices the break.
const NAME_MATCHER_REFERENCE = process.env.CODEGRAPH_RUST_MODULES_REFERENCE ?? path.join(REPO, 'src', 'resolution', 'name-matcher.ts');
const CARGO_REFERENCE = process.env.CODEGRAPH_RUST_MODULES_CARGO_REFERENCE ?? path.join(REPO, 'src', 'resolution', 'frameworks', 'cargo-workspace.ts');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

/** Written cases per step: each parser and walker on the shapes the task names. */
const WRITTEN: Record<string, unknown[]> = {
  getSection: [
    ['', 'workspace'],
    ['[package]\r\nname = "x"\r\n[workspace]\r\nmembers = ["a"]\r\n', 'workspace'],
    ['[workspace]\nmembers = ["a", "b/*"]\n[package]\nname = "p"\n', 'package'],
    ['[a]\n[b]\nx = 1\n', 'a'],
    ['[a]\n[[bin]]\n[workspace]\n', 'a'],
    ['[ a ]\n[a]\nq = 2 # [b]\n', 'a'],
    ['[lib]\npath = "src/lib.rs"\n', 'lib'],
    ['[workspace]\r\n\r\n[dependencies]\r\n', 'workspace'],
    ["[package]\nname = \"x\"\n[workspace]\nmembers = [\"a\"]\n[]\nfoo = 1\n", "workspace"],
  ],
  extractQuotedValues: [
    '',
    '"a", \'b\'',
    '  "  padded  " , ""',
    '"x\\"y", "z\\\\"',
    'no quotes here',
    '"unclosed, "after"',
    '"crates/é", "ñ/x"',
    "'r#type' , \"\\u0041\"",
    '"\\ud83d\\ude00", "a\nb"',
  ],
  getArrayValue: [
    ['', 'members'],
    ['members = ["a", "b/*"]\n', 'members'],
    ['x = 1\nmembers=[\n  "a", # c\n  "b]",\n]\n', 'members'],
    ['members = "not an array"\nmembers = ["later"]\n', 'members'],
    ['exclude = []\nxmembers = ["no"]\n', 'members'],
    ['members = [ ["nested"], \'it\\\'s\' ]', 'members'],
    ['a.members = [1]\n', 'members'],
    ['members\n= ["a"]', 'members'],
    ["[workspace]\nmembers = ['a]']\n", "members"],
    ["[workspace]\nmembers = [\"\"]\n", "members"],
  ],
  parseTargetPaths: [
    '',
    '[lib]\r\npath = "src/lib.rs"\r\n[[bin]]\r\npath = "src\\\\main.rs"\r\n',
    '[[bin]]\npath = "a.rs" # comment\n[[bin]]\npath = \'b.rs\'\n[[example]]\npath = "e/x.rs"\n[[test]]\npath = "t.rs"\n[[bench]]\npath = "bench.rs"\n',
    '[package]\npath = "not-a-target"\n[dependencies]\npath = "../dep"\n',
    '[lib]\n# path = "commented.rs"\npath = "real.rs" #tail\n',
    '[lib]\npath = "é/ñ.rs"\n[lib]\npath = "again.rs"\n',
    '[[bin]]\npath = ""\npath = "ok.rs"',
    "[package]\nname=\"p\"\n[x[[example]]\npath = \"e.rs\"\n",
    "[package]\nname=\"p\"\n[lib] #\npath = \"src/p.rs\"\n",
    "[package]\nname = \"p\"\n\n[lib]\npath=\"src/x.rs\"\n",
    "[package]\nname=\"p\"\n[[example]] x\npath = \"e.rs\"\n",
    "[package]\nname=\"p\"\n[lib]\n# c\rpath = \"src/p.rs\"\n",
  ],
  cleanPath: ['', 'crates/a/', 'crates\\a\\b\\', '/', 'a//', 'é/ñ/', 'x'],
  addCrateAlias: [
    [[], 'mytool-core', 'crates/mytool-core'],
    [[['a-b', 'x']], 'a-b', 'y'],
    [[], 'plain', 'p'],
    [[['a_b', 'old']], 'a-b', 'new'],
    [[], 'é-x', 'd'],

    [[['x-y', 'q']], 'x_y', 'z'],
    [[], 'a_b-c', 'e/f'],
  ],
  rustModuleDir: ['src/net.rs', 'src/net/mod.rs', 'src/lib.rs', 'src/main.rs', 'crate.rs', 'x/y/z.rs', 'é/ñ.rs', 'a/b.RS', '.rs',
    "a.rsb.rs",
  ],
  rustModuleName: ['src/glob.rs', 'src/walk/mod.rs', 'lib.rs', 'main.rs', 'a/lib.rs', 'mod.rs', 'é/ñ.rs', 'x/y.rs',
    "a.rsb.rs",
  ],
  rustManifestDependencies: [
    '',
    '[dependencies]\nserde = "1"\nfutures-util = "0.3"\n',
    '[dev-dependencies]\ntokio-test = { path = "../tokio-test" }\n[build-dependencies]\ncc = "1"\n',
    '[dependencies.log]\nversion = "0.4"\nworkspace = true\n',
    '[workspace.dependencies]\nshared = { path = "shared" }\n[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2" # c\n',
    'renamed = { package = "real-pkg", version = "1" }\nrenamed-two.workspace = true\n[dependencies]\nr#raw = "x"\n',
    '[dependencies]\nlib-x = { path = "crates\\\\lib-x" }\n[dependencies.tokio]\npackage = "tokio-real"\n',
    '[dependencies]\n"quoted-key" = "1"\nx = \'y\'\n',
    '[dependencies]\r\nfoo = "1"\r\n\r\n[features]\r\ndefault = []\r\n',
    "[xdependencies]\na = \"1\"",
    "[dependencies.foo]\n# path = \"z\"\rx",
    "[dependencies.foo]\nxworkspace = true",
    "[dependencies]\nfoo =",
    "[dependencies.foo]\npackage=\"real\"",
    "[dependencies]\nfoo = { path = \"\", path = \"x\" }",
    "[dependencies]\n!x = \"1\"",
    "[dependencies]\n[]\nfoo = \"1\"",
    "[dependencies]\nfoo=\"1\"",
    "[dependencies.foo]\nworkspace =true",
    "[dependencies.foo]\npath=\"x\"",
    "[dependencies]\nfoo = \"1\"\rx",
    "[dependencies.]\nfoo = \"1\"",
    "[target..dependencies]\nfoo = \"1\"",
    "[dependencies.foo]\nmypackage = \"x\"",
    "[dependencies]\n= \"1\"",
    "[dependencies]\nfoo. = \"1\"",
    "[dependencies.foo]\nmypath = \"x\"",
    "[dependencies.foo.bar]\npath = \"p\"",
    "[dependencies.foo]\nworkspace=true",
    "[dependencies]\nfoo.workspace= true",
    "[dependencies.foo]\nworkspace = trueX",
    "[dependencies]\nfoo = { package = \"\", package = \"real\" }",
    "[dependencies] #\nfoo = \"1\"",
  ],
  rustCrateDirOf: [
    ['src/a.rs', ['']],
    ['crates/x/src/y.rs', ['', 'crates/x']],
    ['crates/xy/src/y.rs', ['crates/x', 'crates/xy']],
    ['src/a.rs', ['crates/x']],
    ['a/b.rs', []],
    ['é/ñ/x.rs', ['é', 'é/ñ']],
    ["crates/x/y/z.rs", ["crates/x/y", "crates/x"]],
  ],
  rustUseTreeBindings: [
    '',
    'crate::sync::{watch::{self, Receiver as Rx}, *}',
    'a::b::c',
    'x as y',
    'r#type::{self, r#match}',
    '*',
    '{a, b::c as d, e::*}',
    'std::fs::{self as f, File as _}',
    'a::{b::{c::{d}}, e}',
    '::leading::Path',
    'é::ñ as Ü',
    ",",
    "{",
    "a::{b, c}",
    "a b",
    "a::{,}",
    "a as r#type",
    "a::b as ==r#type",
  ],
  rustCodeBraces: [
    '',
    '{}',
    '{ "}" \'{\' r#"{"# }',
    'mod m { fn f() { let s = "}\\"{"; } }',
    'r##"{"#}"## { x }',
    "let c = '\\u{7f}' ; { }",
    "'a: loop { break 'a; }",
    'mod é { } // { \r\n { }',
    '{\r\n}\r\n{',
    "r\"\\\"{",
    "r\"x\"{",
    "\"\\\\\"{",
    "\\\"",
    "\"\"",
    "\"",
    "r\"",
  ],
  isRustMacroBrace: [
    ['', 0],
    ['vec! {', 5],
    ['macro_rules! m {', 14],
    ['std::println! (x) {', 16],
    ['fn f() {', 6],
    ['x  \r\n  {', 6],
    ['name!  {', 6],
    ['é!{', 2],
    ["macro_rules foo! name {", 22],
    ["macro_rules              ! m {", 29],
    ["{", 0],
  ],
  rustBlockAt: [
    [[], 5],
    [[['a', 0, 100, null], ['b', 10, 20, 0]], 15],
    [[['a', 0, 100, null], ['b', 10, 20, 0]], 25],
    [[['a', 0, 10, null], ['b', 12, 20, null]], 11],
    [[['a', 5, 9, null]], 5],
    [[['a', 5, 9, null]], 8],
    [[['a', 0, 50, null], ['b', 1, 40, 0], ['c', 2, 30, 1]], 29],
  ],
  rustJoin: [
    ['', 'x'],
    ['src', 'mod.rs'],
    ['a/b', 'c'],
    ['é', 'ñ'],

    ['src/', 'lib.rs'],
    ['', ''],
  ],
  rustParentDir: ['src/a.rs', 'a', '', '/x', 'a/b/c/', 'é/ñ'],
  rustBraceDepth: [
    ['', 0],
    ['{ { } }', 3],
    ['{ } } {', 6],
    ['fn f() { if x { y } }', 12],
    ['"{" { }', 6],
    ['{\r\n{', 3],
  ],
  rustHasInlineModules: [
    [[], []],
    [[['a', 0, 9, null]], ['a']],
    [[['a', 0, 50, null], ['b', 1, 40, 0]], ['a', 'b']],
    [[['a', 0, 50, null], ['b', 1, 40, 0]], ['b']],
    [[['a', 0, 50, null], ['b', 1, 40, 0]], ['b', 'a']],
    [[['é', 0, 9, null]], ['é']],
  ],
  rustAttributesBefore: [
    ['', 0],
    ['#[cfg(test)]\n#[path = "x.rs"]\nmod t;', 36],
    ['#[a] #[b]\nfn f', 13],
    [']\nfn f', 4],
    ['#[derive(X)]   \n  pub struct S', 29],
    ['a[0] fn f', 9],
    ['#![no_main]\nfn main', 14],
    ["x", 1],
    ["]", 1],
    ["#[x]\nfn", 5],
  ],
  rustWalkKey: [
    ['src/a.rs', 'src', 4, true, null, null],
    ['src/a.rs', 'src', null, false, 'src/lib.rs', null],
    ['é', '', null, false, null, null],

    ['src/b.rs', 'src', null, false, null, null],
    ['src/c.rs', 'src', 12, true, 'src/lib.rs', null],
    ['x/y.rs', 'x', 2, false, null, [['q.rs', 'x', null, false, null, null]]],
  ],
  rustCfgChoice: [
    [],
    [['src/a.rs', 'src', null, false, null, null]],
    [['src/a.rs', 'src', null, false, null, null], ['src/b.rs', 'src', 7, true, null, null]],
    [['src/a.rs', 'src', null, false, null, null], ['src/b.rs', 'src', null, false, 'x', null], ['é', '', null, true, null, null]],

    [['src/c.rs', 'src', null, false, null, null], ['src/d.rs', 'src', 9, true, null, null], ['é2', '', null, false, null, null]],
    [['m.rs', '', null, false, null, [['a.rs', '', null, false, null, null]]]],
  ],
  rustWrittenBare: [
    ['use x::Result;', 'Result', 4],
    ['let v = a.Result();', 'Result', 10],
    ['fn f() -> Result<T>', 'Result', 0],
    ['x.Result', 'Result', 2],
    ['  Result  ', 'Result', 0],
    ['$Result Result', 'Result', 0],
    ['Result$', 'Result', 0],
    ['é Result', 'Result', 3],
    ['abc', '', 0],
    ['a.b . Result', 'Result', 0],
    ['Result', 'Result', 99],
  ],
  isRustAssocBinding: [
    ['Iterator<Item = &str>', 9, 'Item'],
    ['x<T: A>', 2, 'T'],
    ['f(Item = 1)', 2, 'Item'],
    ['a<b<C> D = 1>', 8, 'D'],
    ["Writable<M: 'static>", 9, 'M'],
    ['if a == b', 3, 'a'],
    ['<X as Y>::Item = 2', 12, 'Item'],
    ['{ Item = 3 }', 2, 'Item'],
    ['a<b -> c<Item = 1>>', 13, 'Item'],
    ["A<(B = 1", 3, "B"],
    ["<B = 1>", 1, "B"],
    ["<a; B = 1>", 4, "B"],
    ["<} B = 1>", 3, "B"],
    ["Tr<fn() -> u8, B = 1>", 15, "B"],
    ["A<)(B = 1", 4, "B"],
    ["A<()B = 1", 4, "B"],
    ["A<Item::B>", 2, "Item"],
    ["<{ B = 1>", 3, "B"],
  ],
  rustQualifiedSelf: [
    '',
    '<T as Trait<A>>',
    '<T>',
    'Vec::<T>',
    '<&mut Foo>',
    '<Foo as a::b::Tr>',
    '<A as B>::  ',
    '<x as >',
    '<A>::',
    '<- A>',
    'x<T>',
    'é<T as U>',
    "<dynFoo>::",
    "T<&'a <>>",
    "<&'a <T>>::",
    "Box<Vec< as )>>",
    "<&mutFoo>::",
    "<&'aFoo>::",
    "<x&y>::",
    "::<T>",
    "<T><&mut <T>Vec>",
    "a>",
  ],
  parseRustImplHeader: [
    '',
    "impl<'a, T> From<&'a Handle> for NonNull<Entry> where T: X {",
    'impl Foo for Bar {',
    'impl Bar {',
    'pub(crate) unsafe impl<T: Into<U>, const N: usize> !Tr<T> for Arc<Vec<T>> {',
    'impl<P: DerefMut> Pin<P> for dyn Visitor {',
    'impl A<B> for C<D> where E: F',
    'impl<> Y for Z<W>',
    'impl X for',
    'impl Trait for é<ñ> {',
    'impl for X {',
    "rfor d",
    "X for wherex",
    "dynTr for B",
    "<A<B, C>> X for Y",
    "X&Y for B",
    "A for B for C",
    "X for &mut <T>",
    "A<X for Y> for Z",
    "A for <B>",
    "X for &'a <T>",
    "X",
    "<A><B> X for Y",
    "a impl for B",
    "a!b for C",
    "X for Y where",
    "X for &'a<T>",
    "unsafeimpl<A> for B",
    "X for Y wherex",
    "impl<constT> X for Y",
    "pub impl<T> X for Y",
    "X for Y Nowhere",
    "A for &mutX<T>",
    "pub() impl<T> X for Y",
    "Xfor Y",
    "X for Foo<x&'a b>",
    "pubimpl<A> for B",
    "X for Nowhere",
    "X Yfor Z",
    "implX for Y",
    "X for <B>",
  ],
  declaresRustVariant: [],
  rustEnumVariants: [],
  rustImplLineAt: [],
  lastRustNameRead: [],
  RUST_MOD_DECL: [
    "xmod h;",
    "xpub mod a;",
    "modfoo;",
    "pub(crate)mod c;",
    "pub() mod a;",
  ],
};

describe.skipIf(!kernelBuilt)("Rust's module system, part one: the leaves in the native kernel", () => {
  const kernel = () => getKernel()!;
  let cached: any = null;
  const ref = (): any => (cached ??= L.loadReference({ typescript: ts, repo: REPO, nameMatcherPath: NAME_MATCHER_REFERENCE, cargoPath: CARGO_REFERENCE }));

  /** Every written input of a step gives the reference's answer. */
  function same(arg: string, inputs: unknown[]): void {
    const r = L.compareStep(ref(), kernel(), arg, inputs, 3);
    expect(r.differenceCount, JSON.stringify(r.differences)).toBe(0);
  }

  it('the constants answer as the reference does', () => {
    for (const c of ['const:RUST_PRELUDE', 'const:RUST_STD_ROOTS', 'const:RUST_MODULE_ITEM_KINDS', 'const:RUST_ASSOCIATED_KINDS', 'MAX_GLOB_WALK_DEPTH']) {
      same(c, [0]);
    }
    same('GLOB_CHARS', ['a*', 'a', '[x]', '{a}', '!', '', 'é?', 'x]']);
    same('SKIP_DIRS', ['target', 'node_modules', '.git', 'dist', 'build', 'src', 'targetx', '']);
    same('RUST_MOD_DECL', ['pub(crate) mod a;\nmod r#b;\nmod c { }\n', '', 'pub mod x ;']);
  });

  for (const arg of Object.keys(WRITTEN)) {
    const cases = WRITTEN[arg];
    if (cases.length === 0) continue;
    it(`${arg}: the written cases give the reference's answers`, () => {
      same(arg, cases);
    });
  }

  it('the context readers: written contexts give the reference answers', () => {
    const file = 'src/m.rs';
    const text = 'pub enum E {\r\n    A,\r\n    B(u8),\r\n}\n\nimpl<T> Tr for E {\n}\n\n#[cfg(x)]\nmod k {}\n';
    const nodes = [
      { id: 'e', kind: 'enum', name: 'E', qualifiedName: 'm::E', filePath: file, language: 'rust', startLine: 1, endLine: 4 },
      { id: 'a', kind: 'enum_member', name: 'A', qualifiedName: 'm::E::A', filePath: file, language: 'rust', startLine: 2, endLine: 2 },
      { id: 'b', kind: 'enum_member', name: 'B', qualifiedName: 'm::E::B', filePath: file, language: 'rust', startLine: 3, endLine: 3 },
      { id: 's', kind: 'struct', name: 'S', qualifiedName: 'm::S', filePath: file, language: 'rust', startLine: 9, endLine: 9 },
    ];
    const ctx = JSON.stringify({ nodes, files: { [file]: text } });
    same('rustImplLineAt', [
      [ctx, file, 0],
      [ctx, file, 6],
      [ctx, file, 9],
      [ctx, 'missing.rs', 3],
    ]);
    same('declaresRustVariant', [
      [ctx, 'e', 'A'],
      [ctx, 'e', 'Z'],
      [ctx, 's', 'A'],
    ]);
    same('rustEnumVariants', [
      [ctx, 'e', 'B'],
      [ctx, 'e', 'A'],
      [ctx, 'e', 'Nope'],
    ]);
  });

  it('the context witnesses: enum variants, declared variants and impl lines give the reference answers', () => {
    // The review's witnesses: a field, a function and an enum_member under an enum; an enum_member of a struct;
    // an enum_member of another enum; a field on a line of its own; impl lines with `unsafe`, `pub()` and `pub(crate)`.
    const file = 'src/v.rs';
    const text = 'enum E {\n    A,\n    B,\n    C\n}\nstruct S;\nfn a() {}\n';
    const nodes = [
      { id: 'e', kind: 'enum', name: 'E', qualifiedName: 'm::E', filePath: file, language: 'rust', startLine: 1, endLine: 5 },
      { id: 'fa', kind: 'field', name: 'A', qualifiedName: 'm::E::A', filePath: file, language: 'rust', startLine: 2, endLine: 2 },
      { id: 'fb', kind: 'field', name: 'B', qualifiedName: 'm::E::B', filePath: file, language: 'rust', startLine: 3, endLine: 3 },
      { id: 'fn', kind: 'function', name: 'A', qualifiedName: 'm::E::A', filePath: file, language: 'rust', startLine: 7, endLine: 7 },
      { id: 's', kind: 'struct', name: 'S', qualifiedName: 'm::S', filePath: file, language: 'rust', startLine: 6, endLine: 6 },
      { id: 'sa', kind: 'enum_member', name: 'A', qualifiedName: 'm::S::A', filePath: file, language: 'rust', startLine: 6, endLine: 6 },
      { id: 'f', kind: 'enum', name: 'F', qualifiedName: 'm::F', filePath: file, language: 'rust', startLine: 8, endLine: 8 },
      { id: 'fm', kind: 'enum_member', name: 'A', qualifiedName: 'm::F::A', filePath: file, language: 'rust', startLine: 8, endLine: 8 },
    ];
    const files = {
      [file]: text,
      'src/u.rs': 'fn a() {}\nunsafeimpl X {\n}\n',
      'src/p.rs': 'pub() impl X {\n}\n',
      'src/q.rs': 'pub(crate)impl X {\n}\n',
    };
    const ctx = JSON.stringify({ nodes, files });
    same('declaresRustVariant', [
      [ctx, 'e', 'A'],
      [ctx, 'e', 'B'],
      [ctx, 'e', 'C'],
      [ctx, 's', 'A'],
      [ctx, 'e', 'Z'],
      [ctx, 'f', 'A'],
    ]);
    same('rustEnumVariants', [
      [ctx, 'e', 'A'],
      [ctx, 'e', 'B'],
      [ctx, 'e', 'C'],
      [ctx, 's', 'A'],
    ]);
    same('rustImplLineAt', [
      [ctx, 'src/u.rs', 0],
      [ctx, 'src/u.rs', 1],
      [ctx, 'src/u.rs', 2],
      [ctx, 'src/u.rs', 3],
      [ctx, 'src/p.rs', 0],
      [ctx, 'src/p.rs', 1],
      [ctx, 'src/q.rs', 0],
      [ctx, 'src/q.rs', 1],
    ]);
  });

  it('generated cases: every step gives the reference answer on 3,000 inputs', () => {
    const count = 3000;
    let k = 0;
    for (const arg of L.STEP_NAMES as string[]) {
      k++;
      if (arg.startsWith('const:') || arg === 'MAX_GLOB_WALK_DEPTH' || arg === 'RUST_MOD_DECL') continue;
      const inputs = L.stepInputsFor(arg, 20261211 + k * 7919, count);
      const r = L.compareStep(ref(), kernel(), arg, inputs, 3);
      expect(r.differenceCount, `${arg}: ${JSON.stringify(r.differences)}`).toBe(0);
    }
  }, 600_000);
});

/**
 * The growth of the four scanners the reading does most work in: the port's time on 500, 2,000, 8,000
 * and 32,000 lines, the least of three runs, each step under 8 times the last (a quadratic reading
 * is 16 times). The `time:` form takes one input and answers its milliseconds (the input is read
 * before the clock starts). Off Windows only: a time bound is not a result beside other jobs (run it
 * under a strict heavy ticket, scripts/resolve-rust-modules-proof.mjs growth prints the same numbers).
 */
describe.skipIf(!kernelBuilt || process.platform === 'win32')("the scanners' growth in the native kernel", () => {
  const sizes = [500, 2000, 8000, 32000];
  const block = 'mod m { fn f() { let x = "}"; } }\n#[cfg(test)]\nuse crate::a::{b::{c, d as e}, *};\nfn g() -> r#"{"# {}\n';
  const fileOf = (lines: number): string => {
    let s = '';
    while (s.split('\n').length < lines) s += block;
    return s;
  };
  // One block per 40 lines; the block lookup is asked of the file's last offset (its text is carried,
  // unread by the port, so that a reading of the whole file per call would show here).
  const blocksOf = (lines: number): Array<[string, number, number, null]> => {
    const out: Array<[string, number, number, null]> = [];
    for (let k = 0; k < Math.max(1, Math.floor(lines / 40)); k++) out.push([`m${k}`, 40 * k, 40 * k + 30, null]);
    return out;
  };
  const cases: Record<string, (lines: number) => unknown> = {
    rustCodeBraces: (n) => fileOf(n),
    rustBlockAt: (n) => {
      const text = fileOf(n);
      const blocks = blocksOf(n);
      return [blocks, blocks.length * 40 - 5, text];
    },
    rustAttributesBefore: (n) => {
      const text = fileOf(n);
      return [text, text.lastIndexOf('fn g')];
    },
    rustUseTreeBindings: (n) => Array.from({ length: n }, () => 'a::{b::{c, d as e}, *}').join(', '),
  };

  it('each step costs under 8 times the last on four times the lines', () => {
    const report: string[] = [];
    for (const [arg, make] of Object.entries(cases)) {
      const times: number[] = [];
      for (const n of sizes) {
        const json = JSON.stringify(make(n));
        let best = Infinity;
        for (let k = 0; k < 3; k++) best = Math.min(best, Number(getKernel()!.debugResolveStep!('time:rustModules', json, arg)));
        times.push(best);
      }
      report.push(`${arg}: ${times.map((t) => t.toFixed(2)).join(' / ')} ms`);
      for (let k = 1; k < times.length; k++) {
        expect(times[k], `${arg} ${sizes[k]} lines against ${sizes[k - 1]}: ${report.join('; ')}`).toBeLessThan(8 * Math.max(times[k - 1], 0.5));
      }
    }
  }, 900_000);
});
