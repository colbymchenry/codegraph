/**
 * Kernel↔wasm Erlang extraction parity (milestone 1 of the Rust port).
 *
 * Asserts the native walker (codegraph-kernel/src/erlang.rs) produces the SAME
 * ExtractionResult as the wasm TreeSitterExtractor — nodes, edges and
 * unresolved refs compared as full objects, IN EMISSION ORDER (rowids feed
 * resolution order) — over the checked-in fixtures:
 *   - torture.erl: every visitNode-hook branch (functions merged per
 *     name/arity across the one-fun_decl-per-clause shape, continuations
 *     across intervening forms, specs matched by arity, docstrings above the
 *     spec, export sets incl. `nowarn_export_all`, macro-named functions,
 *     records with fields and macro names, -type/-opaque, -define constants
 *     with their replacement walked, -behaviour before -module, a macro
 *     module name), the generic attribute leaks (`-nominal`, `-wild(…)`,
 *     `-elif(…)`, `f/?ARITY`), the include/import shapes, and the extractCall
 *     zoo (remote/local/`?MODULE:`/dynamic callees, `fun` refs, records,
 *     macros, gen_server targets incl. the comment-first quirk, the MFA scan
 *     with comments in the argument list);
 *   - torture.app.src: the OTP application tuple (and a comment that shifts
 *     `namedChildren[2]`), the same text under a `.erl` path, and an escript;
 *   - torture_ws.erl: docstrings whose comments hold U+0085 / U+FEFF, which
 *     JS trim() and \s treat the reverse of Rust's (checklist Q11);
 *   - torture_surrogate.erl: signatures cut inside a surrogate pair, compared
 *     as node:sqlite stores them (checklist Q9: the one place the decoded
 *     results differ, by a lone surrogate the UTF-8 wire cannot carry);
 *   - torture_gs_empty.erl: gen_server targets that come to the empty atom
 *     through a macro (redefinitions, ?MODULE first, function-like macros);
 *   - torture_star.erl: docstring comments whose `*` line strip runs over
 *     runs of line terminators (with lone-CR variants and a linear-time pin);
 * plus CRLF and BOM variants derived in memory (#1329) and a defer pin.
 *
 * Every wasm extraction here uses a path no other wasm extraction in this
 * process used: languages/erlang.ts keeps its per-file facts in module
 * state keyed by path (checklist Q1), so extracting one path twice is not
 * what an index does.
 *
 * The full-repo sweeps live in scripts/kernel-parity.mjs (cowboy / ejabberd /
 * emqx for the gate); this suite keeps the invariant alive in `npm test`.
 * Skips when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1 turns that
 * into a failure (kernel-scaffold.test.ts).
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

/** Full objects, key order normalized, ROW ORDER KEPT. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  const s = (o: object): string => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => s(n)),
    edges: result.edges.map(s),
    refs: result.unresolvedReferences.map(s),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel Erlang extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['erlang']);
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

  function assertParity(filePath: string, source: string, minNodes = 1): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'erlang');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'erlang');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
  const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

  it('torture fixture: hook branches, attribute leaks, the call zoo', () => {
    const result = assertParity('src/torture.erl', read('torture.erl'), 40);
    const refs = result.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName}`);
    const fn = (name: string) => result.nodes.filter((n) => n.kind === 'function' && n.name === name);

    // Pin the Erlang-distinctive behaviour on the KERNEL arm, so both arms
    // drifting together can't silently lose it (checklist):
    // arity rides on the qualified name, never the name; clauses merge.
    expect(fn('init').map((n) => n.qualifiedName)).toEqual(['torture::init/1', 'torture::init/2']);
    // A continuation clause after an intervening -define still merges, and
    // grows endLine but keeps the first clause's endColumn.
    expect(fn('clause_only')).toHaveLength(1);
    // The spec signs the function; the comments above the spec document it.
    expect(fn('start')[0]!.signature).toBe('-spec start(Arg :: term()) -> {ok, pid()}.');
    expect(fn('start')[0]!.docstring).toBe('@doc Start it.\nSecond line.');
    // remote calls carry the call-site arity; gen_server reaches its target.
    expect(refs).toContain('calls gen_server::start_link/4');
    expect(refs).toContain('calls kv_store::handle_cast/2');
    // Q2: -nominal is walked generically, so its type call leaks.
    expect(refs).toContain('calls integer/0');
    // Q5: a comment first in the argument list hides the MFA arity.
    expect(refs).toContain('calls m::f');
    // Q10: an empty behaviour name is still a ref.
    expect(refs).toContain('implements ');
  });

  it('torture fixture CRLF parity', () => {
    assertParity('src/torture_crlf.erl', crlf(read('torture.erl')), 40);
  });

  it('torture fixture BOM parity', () => {
    assertParity('src/torture_bom.erl', '﻿' + read('torture.erl'), 40);
  });

  // A path that holds backslashes reaches extraction only through a direct
  // call: the indexer turns every `\` into `/` before it extracts, on every
  // platform, so an index never stores one. Both arms take the module's own
  // name from the path split on `/` alone, so `?MODULE` keeps the backslashes.
  // The file node's name is the one place the platform shows: the reference
  // asks path.basename, for which `\` separates only on Windows, and the kernel
  // splits on both everywhere. Hence one test per platform.
  it.runIf(process.platform === 'win32')('gen_server own module comes from a Windows-style path split on / only', () => {
    const src = '-module(w).\nf() -> gen_server:call(?MODULE, x).\n';
    const result = assertParity('apps\\a\\src\\w_win.erl', src, 2);
    expect(result.unresolvedReferences.map((r) => r.referenceName)).toContain('apps\\a\\src\\w_win::handle_call/3');
  });

  it.runIf(process.platform !== 'win32')('gen_server own module comes from a path holding backslashes split on / only (POSIX: the reference names the file node by the whole path)', () => {
    const src = '-module(w).\nf() -> gen_server:call(?MODULE, x).\n';
    const filePath = 'apps\\a\\src\\w_win.erl';
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, src, 'erlang');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, src, 'erlang');
    delete process.env.CODEGRAPH_KERNEL;

    for (const result of [viaKernel!, viaWasm]) {
      expect(result.unresolvedReferences.map((r) => r.referenceName)).toContain('apps\\a\\src\\w_win::handle_call/3');
    }
    // To POSIX's path.basename a backslash is a character of the file's name.
    const fileName = (result: ExtractionResult) => result.nodes.find((n) => n.kind === 'file')!.name;
    expect(fileName(viaWasm)).toBe(filePath);
    expect(fileName(viaKernel!)).toBe('w_win.erl');
    // Nothing else differs between the arms.
    const unnamed = (result: ExtractionResult): ExtractionResult => ({
      ...result,
      nodes: result.nodes.map((n) => (n.kind === 'file' ? { ...n, name: '' } : n)),
    });
    const k = canon(unnamed(viaKernel!));
    const w = canon(unnamed(viaWasm));
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(3);
  });

  it('OTP application resource files: .app.src, .app, and the same text as a module', () => {
    const text = read('torture.app.src');
    const app = assertParity('apps/myapp/src/myapp.app.src', text, 1);
    const names = app.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName}`);
    expect(names).toEqual([
      'references myapp_app',
      'imports kernel',
      'imports stdlib',
      'imports quoted app',
      'imports cowlib',
      'imports inc_app',
      'references second_app',
      'calls other_call/1',
    ]);
    assertParity('ebin/myapp.APP', text, 1);
    assertParity('apps/myapp/src/myapp_crlf.app.src', crlf(text), 1);
    const asModule = assertParity('apps/myapp/src/notapp.erl', text, 1);
    expect(asModule.unresolvedReferences.map((r) => r.referenceName)).toEqual(['other_call/1']);
  });

  it('escripts: shebang and the %%! line', () => {
    const src = '#!/usr/bin/env escript\n%%! -smp enable\nmain(Args) ->\n    io:format("~p~n", [Args]),\n    helper(Args).\nhelper(_) -> ok.\n';
    const result = assertParity('bin/tool.escript', src, 3);
    expect(result.nodes.find((n) => n.name === 'main')!.docstring).toBe('! -smp enable');
    assertParity('bin/tool_crlf.escript', crlf(src), 3);
  });

  it('UTF-16 columns and slices', () => {
    const src = "-module(u).\n'emoji\u{1F600}'(X) -> io:format(\"\u{1F600}\u{1F600}\", [after_emoji(X)]).\n";
    const result = assertParity('src/u.erl', src, 3);
    const ref = result.unresolvedReferences.find((r) => r.referenceName === 'after_emoji/1');
    expect(ref?.column).toBe(35);
  });

  it('docstrings clean U+0085 and U+FEFF as JS trim() and \\s do (checklist Q11)', () => {
    const result = assertParity('src/torture_ws.erl', read('torture_ws.erl'), 10);
    const doc = (name: string) => result.nodes.find((n) => n.name === name)!.docstring;
    // JS strips U+FEFF as a space and keeps U+0085 as text: Rust's own
    // trim() and \s do the reverse.
    expect(doc('f')).toBe('lead feff');
    expect(doc('g')).toBe('trailing nel\u0085');
    expect(doc('h')).toBe('a\u0085b\n\u0085');
    assertParity('src/torture_ws_crlf.erl', crlf(read('torture_ws.erl')), 10);
  });

  it('a signature cut inside a surrogate pair stores what the reference stores (checklist Q9)', () => {
    const text = read('torture_surrogate.erl');
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('src/torture_surrogate.erl', text, 'erlang');
    expect(viaKernel).not.toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/torture_surrogate.erl', text, 'erlang');
    delete process.env.CODEGRAPH_KERNEL;

    // The reference's .slice(0, n) keeps a lone high surrogate, which the
    // kernel's UTF-8 wire cannot carry. node:sqlite stores it as U+FFFD, and
    // so does the kernel: compared as stored, the results are identical.
    const REPLACEMENT = String.fromCharCode(0xfffd);
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
    const stored = (r: ExtractionResult): ExtractionResult =>
      JSON.parse(JSON.stringify(r, (_k, v: unknown) => (typeof v === 'string' ? v.replace(lone, REPLACEMENT) : v)));
    const k = canon(viaKernel!);
    const w = canon(stored(viaWasm));
    expect(k.nodes).toEqual(w.nodes);
    expect(k.edges).toEqual(w.edges);
    expect(k.refs).toEqual(w.refs);

    // Every `_in` form is cut inside the pair on the reference side (so the
    // fixture keeps biting), and the controls are not.
    const sig = (r: ExtractionResult, name: string) => r.nodes.find((n) => n.name === name)!.signature!;
    for (const name of ['s_in', 'r_in', 't_in', 'o_in', 'D_IN']) {
      expect(sig(viaWasm, name), name).toMatch(/[\uD800-\uDBFF]$/);
      expect(sig(viaKernel!, name).endsWith(REPLACEMENT), name).toBe(true);
    }
    for (const name of ['s_end', 's_after', 'r_end', 't_end']) {
      expect(sig(viaKernel!, name), name).toBe(sig(viaWasm, name));
    }

    // What node:sqlite really stores for the reference's string.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (v TEXT)');
    db.prepare('INSERT INTO t VALUES (?)').run(sig(viaWasm, 's_in'));
    const row = db.prepare('SELECT v FROM t').get() as { v: string };
    db.close();
    expect(row.v).toBe(sig(viaKernel!, 's_in'));
  });

  it('a gen_server target macro defined as the empty atom is no target', () => {
    const result = assertParity('src/torture_gs_empty.erl', read('torture_gs_empty.erl'), 3);
    const handlers = result.unresolvedReferences
      .map((r) => r.referenceName)
      .filter((n) => /::handle_(call|cast)\/\d$/.test(n));
    // `-define(S, '')` gives '' from the macro table, which the reference's
    // `if (targetModule)` drops: no `::handle_call/3` with an empty module.
    expect(handlers.filter((n) => n.startsWith('::'))).toEqual([]);
    // The last definition wins, and ?MODULE is checked before the atom table.
    expect(handlers).toContain('b::handle_call/3');
    expect(handlers).toContain('g::handle_call/3');
    expect(handlers).toContain('torture_gs_empty::handle_call/3');
    expect(handlers).not.toContain('a::handle_call/3');
    assertParity('src/torture_gs_empty_crlf.erl', crlf(read('torture_gs_empty.erl')), 3);
    const small = "-module(m).\n-define(S, '').\nf(X) -> gen_server:call(?S, X), gen_server:cast(?S, X).\n";
    const r = assertParity('src/gs_empty_small.erl', small, 2);
    expect(r.unresolvedReferences.some((x) => x.referenceName.startsWith('::'))).toBe(false);
  });

  it('the `*` line strip over runs of line terminators in one comment', () => {
    // torture_star.erl holds its runs as U+2028 / U+2029 (git keeps them);
    // a lone CR is the same to the cleaner and is derived here.
    const LS = String.fromCharCode(0x2028);
    const PS = String.fromCharCode(0x2029);
    const text = read('torture_star.erl');
    const result = assertParity('src/torture_star.erl', text, 14);
    const doc = (name: string) => result.nodes.find((n) => n.kind === 'function' && n.name === name)!.docstring;
    // The strip still fires after a run (so the fixture keeps biting).
    expect(doc('run_star')).toBe('starred');
    expect(doc('many_stars')).toBe(['a', 'b', 'c', 'd'].join(LS));
    expect(doc('two_lines')).toBe('first\nsecond');
    assertParity('src/torture_star_cr.erl', text.split(LS).join('\r').split(PS).join('\r'), 14);
    assertParity('src/torture_star_crlf.erl', crlf(text), 14);
  });

  it('the `*` line strip is linear in a run of line terminators', () => {
    // `^\s*\*\s?` is tried after every terminator, and each try's `\s*` runs
    // to the same run end: scanned again from each, 400,000 lone CRs took
    // minutes. Remembering the run end makes it one pass.
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    for (const body of ['\r'.repeat(400_000), '\r '.repeat(200_000), String.fromCharCode(0x2028).repeat(400_000)]) {
      const src = `-module(c).\n%${body}* x\nf() -> ok.\n`;
      const t0 = performance.now();
      const r = tryKernelExtract('src/star_run.erl', src, 'erlang');
      const ms = performance.now() - t0;
      expect(r).not.toBeNull();
      expect(r!.nodes.find((n) => n.name === 'f')!.docstring).toBe('x');
      expect(ms).toBeLessThan(5_000);
    }
  }, 60_000);

  it('files with parse errors defer to the wasm extractor (recovery is encoding-dependent)', () => {
    const broken = '-module(b).\n-export([bad]).\nok() -> ok.\n';
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtract('src/broken.erl', broken, 'erlang')).toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/broken_wasm.erl', broken, 'erlang');
    delete process.env.CODEGRAPH_KERNEL;
    expect(viaWasm.nodes.some((n) => n.kind === 'function' && n.name === 'ok')).toBe(true);
  });
});
