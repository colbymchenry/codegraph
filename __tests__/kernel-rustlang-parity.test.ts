/**
 * Kernel↔wasm Rust extraction parity (R7b of the kernel migration).
 *
 * Asserts the native walker (codegraph-kernel/src/rustlang.rs) produces the
 * SAME ExtractionResult as the wasm TreeSitterExtractor — nodes, edges, and
 * unresolved refs compared as canonicalized multisets — over the checked-in
 * torture fixture (torture.rs: impl/trait quirks incl. generic / lifetime /
 * reference / scoped / generic-trait impl receivers (#1588), unit structs
 * (a bodiless struct IS a definition — both walkers mint a node), phantom
 * const identifiers, use-binding refs incl. nested groups + wildcard-emits-
 * nothing, chained-call re-encode, turbofish, Rocket route macros body-only,
 * fn-ref shapes, value-ref shadowing, attribute-broken docstrings, dead-code
 * isAsync) and its CRLF variant (derived in-memory — #1329 docstring
 * semantics).
 *
 * The full-repo sweep lives in scripts/kernel-parity.mjs (ripgrep/tokio/
 * rust-analyzer for the §5 gate); this suite keeps the invariant alive in
 * `npm test`. Skips when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1
 * turns that into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'kernel-parity');

function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes
      .map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort()))
      .sort(),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())).sort(),
    refs: result.unresolvedReferences
      .map((r) => JSON.stringify(r, Object.keys(r).sort()))
      .sort(),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel Rust extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['rust']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  function assertParity(filePath: string, source: string, minNodes = 3): void {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'rust');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'rust');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
  }

  it('preserves Tauri command attributes without treating comments or strings as registrations', () => {
    const source = `
#[tauri::command]
fn port() -> u16 { 4000 }
#[tauri :: command(rename_all = "snake_case")]
/* between attributes */
#[allow(dead_code)]
pub async fn settings() {}
// #[tauri::command]
fn ordinary() {}
const TEXT: &str = r#"#[tauri::command]"#;
fn after_string() {}
#[other::command]
fn unrelated() {}
#[tauri::command]
fn outer() { fn inner() {} }
fn next() {}
`;
    assertParity('commands.rs', source);
    assertParity('commands.rs', source.replace(/\n/g, '\r\n'));
  });

  it('variant paths reference their receiver (#2328)', () => {
    const source = `
use crate::mode::{self, Mode};
const DEFAULT: Mode = Mode::A;
impl Mode {
    fn flip(&self) -> u8 {
        let _s = "ü"; let _x = Self::B;
        match self { Self::A => 1, Mode::C(x) => *x, mode::Mode::D { x } => *x, _ => 0 }
    }
}
trait Tr { fn t(&self) { let _ = Self::K; } }
fn uses() {
    use crate::mode::Mode::A;
    let _a = crate::mode::Mode::A; let _b = Mode::C(1); let _c = Mode::D { x: 2 };
    let _d = Mode::new(); let _e = util::take(3); let _f = u8::MAX; let _g = Limits::MAX;
    let _h = xs.map(Mode::C); let _i = Option::<u8>::None; let _j = Mode::A.flip();
    if let Mode::C(x) | Mode::B = m {}
    match o { Option::Some(_) => std::cmp::Ordering::Less, _ => cmp::Ordering::Greater };
}
`;
    assertParity('variants.rs', source);
    assertParity('variants.rs', source.replace(/\n/g, '\r\n'));

    // Not vacuous: each path to a capitalized member outside a call's callee,
    // a struct literal and a `use` is a `references` ref to its receiver
    // (`Self` read as the impl's type; none in a trait). The resolver decides
    // which of them name a project enum's variant.
    process.env.CODEGRAPH_KERNEL = '0';
    const refs = extractFromSource('variants.rs', source, 'rust').unresolvedReferences;
    delete process.env.CODEGRAPH_KERNEL;
    const lines = source.split('\n');
    const paths = refs
      .filter((r) => r.referenceKind === 'references' && /^\w+\s*::/.test(lines[r.line - 1]!.slice(r.column)))
      .map((r) => `${r.referenceName}:${r.line}`);
    expect(paths.sort()).toEqual([
      'Limits:14', 'Mode:13', 'Mode:15', 'Mode:15', 'Mode:16', 'Mode:16', 'Mode:3', 'Mode:6',
      'Mode:7', 'Mode:7', 'Mode:7', 'Option:17', 'Ordering:17', 'Ordering:17',
    ]);
  });

  it('a call keeps its receiver chain of fields and method calls (#2836)', () => {
    const links = Array.from({ length: 17 }, (_, i) => `l${i}()`).join('.');
    const source = `
pub struct Svc { services: Services, store: Box<dyn Store>, pair: (u8, Config) }
impl Svc {
    fn chains(&self, vis: &Vis) {
        self.services.store.put("a"); let _ = self.services.store.put("ü");
        self
            .services // rustfmt
            .store
            .put("c");
        self.store().put("m"); self.store.put("d"); self.put("e"); vis.put(1);
        vis.map.get("k").get(0); self.0.len(); self.pair.1.port();
        vis.get::<u8>(1).put::<u16>(2); vis.a.b().c.d();
        Foo::new().a().b(); (vis).a.b(); self.a?.b(); self.a.b().await.c(); vis[0].a.b();
        r#vis.a.b(); vis.${links}.m();
    }
}
`;
    assertParity('chains.rs', source);
    assertParity('chains.rs', source.replace(/\n/g, '\r\n'));

    // Not vacuous: the chains are kept, the other receivers keep their old names.
    process.env.CODEGRAPH_KERNEL = '0';
    const names = new Set(extractFromSource('chains.rs', source, 'rust').unresolvedReferences
      .filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName));
    delete process.env.CODEGRAPH_KERNEL;
    for (const name of [
      'self.services.store.put', 'self.store().put', 'self.store.put', 'self.put', 'vis.put', 'vis.map.get',
      'vis.map.get().get', 'self.0.len', 'self.pair.1.port', 'vis.get', 'vis.get().put', 'vis.a.b().c.d',
      'Foo::new().a', 'b', 'c', 'm',
    ]) {
      expect(names, name).toContain(name);
    }
  });

  it('a function passed through its path is a function_ref, in both extractors (#3254)', () => {
    const source = `
pub struct Graph { n: u32 }
impl Graph {
    pub fn counts(&self) -> u32 { self.n }
    fn all(v: Vec<u32>) -> Vec<u32> { v.into_iter().map(Self::double).collect() }
    fn double(x: u32) -> u32 { x * 2 }
}
fn report(g: Option<&Graph>, v: Vec<u32>, mut h: Holder) {
    let _ = g.map(Graph::counts); let _ = v.iter().map(crate::util::helper);
    register(m::helper2); h.cb = other::handler; let s = Holder { cb: r#mod::r#fn };
    let arr = [m::cb_a, m::cb_b]; let _ = "ü"; let _ = g.map(m ::  spaced);
    let _ = v.iter().map(Kind::Wrap); let _ = v.iter().map(Limits::MAX);
    let _ = v.iter().map(Vec::<u8>::new); let _ = v.iter().map(m::/* c */commented);
    let _ = Graph::counts(&Graph { n: 1 });
}
`;
    assertParity('path-values.rs', source);
    assertParity('path-values.rs', source.replace(/\n/g, '\r\n'));

    // Not vacuous: the kernel itself emits each path value, at its last segment.
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('path-values.rs', source, 'rust')!;
    const lines = source.split('\n');
    const values = viaKernel.unresolvedReferences
      .filter((r) => r.referenceKind === 'function_ref' && r.referenceName.includes('::'))
      .map((r) => `${r.referenceName}@${lines[r.line - 1]!.slice(r.column).match(/^\w+/)?.[0]}`);
    expect(values.sort()).toEqual([
      'Graph::counts@counts', 'Self::double@double', 'crate::util::helper@helper', 'm::cb_a@cb_a', 'm::cb_b@cb_b',
      'm::helper2@helper2', 'm::spaced@spaced', 'other::handler@handler', 'r#mod::r#fn@r',
    ]);
  });

  it('calls and variant paths in expression macros, in both extractors (#3251)', () => {
    const source = `
impl Code {
    fn is_known(self) -> bool { matches!(self, Code::Bad | Code::Good(_) | m::Code::Odd { .. }) }
}
fn shapes(f: &mut Formatter, v: &Vis, x: Option<u8>) {
    write!(f, "{} {}", self.code.as_str(), v.a.b().c.d());
    let _ = "ü"; println!("{e} {}", label(), crate::util::take::<u8>(3), ::std::mem::take(&mut y));
    assert_eq!(Foo::new().a().b(), u8::max(1, 2), "{}", (j).k());
    let _ = vec![false; size()]; let _ = vec![a(), b.c()];
    let _ = serde_json::json!({"k": v(), "n": [w(), x?.y()], "z": Mode::A});
    assert!(matches!(x, Some(n) if n.ok()), "{}", format!("{}", inner()).len());
    debug_assert!(v.get::<u8>(1).put(2) && z.await.h() && "s".len() > 0 && 1.5.s() == 0.0);
    dsl!(hidden() => other()); println!("{}", dsl!(hidden2()));
    markup! { <a>{ unseen() }</a> } lib::select! { a = seen(1) => {} } quote::quote!(unseen2());
    let _ = format!("{}", |q| q.r(), );
    let _ = format!("{:?}", Foo { a: t(), ..Default::default() });
    let _ = format!("{:?} {:?} {:?}", a.union(b), x.default(), gen());
}
`;
    assertParity('macros.rs', source);
    assertParity('macros.rs', source.replace(/\n/g, '\r\n'));

    // Not vacuous: the kernel itself reads the macros' arguments, each where
    // its expression starts, and the calls alone in one it doesn't know. (Which
    // of those are code is for resolution to say.)
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('macros.rs', source, 'rust')!;
    const lines = source.split('\n');
    const got = viaKernel.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls' || r.referenceKind === 'references')
      .map((r) => `${r.referenceKind === 'calls' ? 'C' : 'R'} ${r.referenceName}@${lines[r.line - 1]!.slice(r.column).match(/^(?:::)?\w+/)?.[0]}`);
    for (const ref of [
      'R Code@Code', 'C self.code.as_str@self', 'C v.a.b().c.d@v', 'C label@label', 'C crate::util::take@crate',
      'C ::std::mem::take@::std', 'C Foo::new().a@Foo', 'C b@Foo', 'C u8::max@u8', 'C size@size', 'C a@a', 'C b.c@b',
      'C v@v', 'C w@w', 'C y@x', 'R Mode@Mode', 'C n.ok@n', 'C inner@inner', 'C len@format', 'C v.get@v',
      'C v.get().put@v', 'C h@z', 'C q.r@q', 'C t@t', 'C Default::default@Default', 'C a.union@a', 'C x.default@x',
      'C gen@gen', 'C hidden@hidden', 'C other@other', 'C hidden2@hidden2', 'C seen@seen', 'C unseen@unseen',
    ]) {
      expect(got, ref).toContain(ref);
    }
    for (const ref of ['C unseen2@unseen2', 'C Some@Some', 'C len@undefined', 'C s@1']) {
      expect(got, ref).not.toContain(ref);
    }
  });

  it('function values in expression macros and in macros the file declares, in both extractors (#3484)', () => {
    const source = `
// Not ASCII, ahead of the declarations the readers look up by offset: é ✓ 🚀
macro_rules! wrap { ($($t:tt)*) => { $($t)* }; }
macro_rules! check {
    ($e:expr) => { if !$e { return false; } };
    ($e:expr, $($arg:tt)+) => { if !$e { eprintln!($($arg)+); return false; } };
}
macro_rules! text { ($($t:tt)*) => { stringify!($($t)*) }; }
macro_rules! dropped { ($($t:tt)*) => {}; }
macro_rules! keyed { ($k:ident => $($t:tt)*) => { $($t)* }; }
macro_rules! munch { () => { 0 }; ($h:tt $($t:tt)*) => { 1 + munch!($($t)*) }; }
macro_rules! twice { ($($t:tt)*) => { $($t)* }; }
macro_rules! twice { ($t:ty) => { 0 }; }
// macro_rules! commented { ($e:expr) => { $e }; }
const TEXT: &str = "macro_rules! quoted { ($e:expr) => { $e }; }";
fn row() {} fn pred() {} fn label() {} fn on_a() {} fn on_b() {} fn seen() {} fn short() {}
fn not_text() {} fn not_dropped() {} fn not_keyed() {} fn not_munched() {} fn not_twice() {}
fn not_other() {} fn not_rooted() {} fn not_commented() {} fn not_quoted() {}
fn shapes(items: Vec<u64>, opt: Option<u64>) -> bool {
    let _ = serde_json::json!({ "rows": items.iter().filter_map(row).collect::<Vec<_>>(), "k": [on_a, on_b] });
    assert!(items.iter().all(pred) && items.iter().any(m::helper) && call(Self::double, crate::util::take, r#mod::r#fn));
    let _ = vec![on_a, on_b]; let _ = vec![on_a; 3]; let _ = std::vec![m::cb];
    let _ = dbg!([on_a, m::cb_b].len());
    let _ = vec![Route { path: "/", handler: on_a, 0: on_b, other: m :: spaced , short }];
    let _ = format!("{} {}", seen, wrap(Some(seen), None, self, Vec::<u8>::new, Kind::Variant, a.b, f(), &on_a, u8::max));
    let _ = matches!(opt, Some(seen) if take(seen));
    let _ = dbg!(match opt { Some(seen) => keep(seen), None => 0 });
    wrap!(items.iter().map(label).count()); crate::wrap!(reg(on_a)); self::check!(reg(on_b));
    check!(items.iter().all(pred), "{}", items.iter().map(label).count());
    println!("{}", wrap!(reg(row)));
    text!(reg(not_text)); dropped!(reg(not_dropped)); keyed!(k => reg(not_keyed)); munch!(reg(not_munched));
    twice!(reg(not_twice)); other::wrap!(reg(not_other)); ::wrap!(reg(not_rooted));
    commented!(reg(not_commented)); quoted!(reg(not_quoted));
    true
}
`;
    assertParity('macro-values.rs', source);
    assertParity('macro-values.rs', source.replace(/\n/g, '\r\n'));

    // Not vacuous: the kernel itself reads the values, each at its name (a
    // path's at its last segment), and the calls in every macro's arguments.
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('macro-values.rs', source, 'rust')!;
    const lines = source.split('\n');
    const values = viaKernel.unresolvedReferences
      .filter((r) => r.referenceKind === 'function_ref')
      .map((r) => `${r.referenceName}@${lines[r.line - 1]!.slice(r.column).match(/^\w+/)?.[0]}`);
    expect(values.sort()).toEqual([
      'Self::double@double', 'crate::util::take@take', 'label@label', 'm::cb@cb', 'm::cb_b@cb_b', 'm::helper@helper',
      'm::spaced@spaced', 'on_a@on_a', 'on_b@on_b', 'pred@pred', 'r#mod::r#fn@r', 'row@row', 'seen@seen', 'u8::max@max',
    ]);
    const calls = viaKernel.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName);
    expect(calls.filter((c) => c === 'reg')).toHaveLength(12);
  });

  it('torture fixture: impl/trait quirks, use bindings, chains, fn-refs, value-refs, route macros', () => {
    const file = path.join(FIXTURE_DIR, 'torture.rs');
    assertParity('fixtures/torture.rs', fs.readFileSync(file, 'utf8'), 20);
  });

  // CRLF variant — the shape every Windows autocrlf checkout has. Derived in
  // memory so no platform or editor can silently normalize it away; pins the
  // JS-multiline-^ docstring semantics for `///` runs (#1329).
  it('torture fixture CRLF parity', () => {
    const file = path.join(FIXTURE_DIR, 'torture.rs');
    const crlf = fs.readFileSync(file, 'utf8').replace(/(?<!\r)\n/g, '\r\n');
    assertParity('fixtures/torture.rs (crlf)', crlf, 20);
  });

  // A file with parse errors: the kernel reads an all-ASCII one itself
  // (policy Ascii, docs/design/kernel-error-trees.md), at parity with the
  // wasm extractor; one with a character outside ASCII still defers to it.
  it('files with parse errors: an all-ASCII one at parity, one outside ASCII defers to the wasm extractor', () => {
    const broken = 'fn f( {\n  return }} 12 (\n';
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('src/broken.rs', broken, 'rust');
    expect(viaKernel).not.toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/broken.rs', broken, 'rust');
    delete process.env.CODEGRAPH_KERNEL;
    expect(viaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes).toEqual(w.nodes);
    expect(k.edges).toEqual(w.edges);
    expect(k.refs).toEqual(w.refs);
    expect(viaKernel!.errors).toEqual(viaWasm.errors);

    const wide = 'fn f( {\n  return }} "é" 12 (\n';
    expect(tryKernelExtract('src/broken-wide.rs', wide, 'rust')).toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const wideViaWasm = extractFromSource('src/broken-wide.rs', wide, 'rust');
    delete process.env.CODEGRAPH_KERNEL;
    expect(wideViaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
  });
});
