/**
 * Kernel↔wasm Solidity extraction parity (rust-port milestone 1).
 *
 * Asserts the native walker (codegraph-kernel/src/solidity.rs) produces the
 * SAME ExtractionResult as the wasm TreeSitterExtractor — nodes, edges and
 * unresolved refs compared full-object and IN ORDER (emission order becomes
 * DB rowid order, which resolution iterates) — over the checked-in torture
 * fixture (torture.sol: the four import forms, top-level constants incl. the
 * bare-identifier twin node, file-level error/struct/enum/type, free
 * functions, abstract contract with dotted and argument-carrying
 * inheritance, every state-variable shape (initializers never walked), the
 * visitNode hook's struct/enum/event/error nodes, a >200-unit event
 * signature with an emoji, modifiers with and without parens, constructor
 * base invocations, fallback/receive, the modifier_invocation `calls` refs
 * (#1170) incl. the dotted `Base.mod` → `Base` quirk, the emit/revert callee
 * zoo (`("bad")`, `()`, comment-first callees), call options as
 * instantiations, `new` shapes, receiver drops for this/super/self/cls,
 * literal receivers, try/catch, assembly, UTF-16 columns after `é😀`, doc
 * comments that begin or end with U+FEFF, U+0085, U+00A0, U+2028 or U+3000,
 * and dotted call-option chains) and its CRLF and BOM variants (derived in
 * memory — #1329).
 *
 * The full-repo sweep lives in scripts/kernel-parity.mjs (v3-core /
 * openzeppelin-contracts / chainlink-evm for the §5 gate); this suite keeps
 * the invariant alive in `npm test`. Skips when no kernel binary is staged;
 * CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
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

/** Full-object, key-order-normalized, emission-order-preserving. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel Solidity extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['solidity']);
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

  function assertParity(filePath: string, source: string, minNodes = 3): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'solidity');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'solidity');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  const torture = (): string => fs.readFileSync(path.join(FIXTURE_DIR, 'torture.sol'), 'utf8');

  it('torture fixture: hook nodes, dispatch ladder, call zoo, modifier calls', () => {
    const result = assertParity('fixtures/torture.sol', torture(), 80);

    // Pin the Solidity-distinctive quirks on the KERNEL arm so both arms
    // drifting together can't silently lose them (checklist §Quirks).
    const refs = result.unresolvedReferences.map((r) => `${r.referenceKind}:${r.referenceName}`);
    // modifier_invocation outside the body walk (#1170), and the base
    // constructor invocations; a dotted modifier names its first segment.
    expect(refs).toContain('calls:onlyOwner');
    expect(refs).toContain('calls:ERC20');
    expect(refs).toContain('calls:Base');
    // Modifier arguments and state-variable initializers are never walked.
    expect(refs).not.toContain('calls:getAdmin');
    expect(refs).not.toContain('calls:computeSupply');
    // revert's parenthesized and empty argument lists become callee names.
    expect(refs).toContain('calls:("bad")');
    expect(refs).toContain('calls:()');
    // A comment written before an emitted event is the callee.
    expect(refs).toContain('calls:/*c*/');
    // Call options are a struct_expression, an instantiation kind.
    expect(refs).toContain('instantiates:helper');
    expect(refs).toContain('calls:new Token');
    // The bare-identifier constant value mints a second constant node.
    const supply = result.nodes.filter((n) => n.kind === 'constant' && n.name === 'MAX_SUPPLY');
    expect(supply).toHaveLength(2);
    // Contracts carry no docstring; functions do.
    expect(result.nodes.find((n) => n.kind === 'class' && n.name === 'Token')?.docstring).toBeUndefined();
    expect(result.nodes.find((n) => n.name === 'transfer' && n.qualifiedName === 'Token::transfer')?.docstring)
      .toBe('transfer docs\nsecond line');
    // Doc comments are trimmed with JavaScript's whitespace: U+0085 is kept,
    // U+FEFF is not, and a `*` after U+0085 is not a continuation marker
    // (verification round 2, finding 1).
    const doc = (name: string): string | undefined => result.nodes.find((n) => n.name === name)?.docstring;
    expect(doc('nelEnd')).toBe('a\u0085');
    expect(doc('bomEnd')).toBe('b');
    expect(doc('nelStar')).toBe('\u0085* c');
    expect(doc('lineSep')).toBe('h i');
    // A call-option chain names what follows the last `.` of each level's
    // whole constructor text (verification round 2, finding 2).
    expect(refs).toContain('instantiates:b}');
  });

  // CRLF variant — the shape every Windows autocrlf checkout has. Derived in
  // memory so no platform or editor can silently normalize it away; pins the
  // JS-multiline-^ docstring semantics for `///` and `/** */` runs (#1329).
  it('torture fixture CRLF parity', () => {
    assertParity('fixtures/torture.sol (crlf)', torture().replace(/(?<!\r)\n/g, '\r\n'), 80);
  });

  it('torture fixture BOM parity', () => {
    assertParity('fixtures/torture.sol (bom)', '﻿' + torture(), 80);
  });

  const MICROS: Array<{ name: string; source: string; minNodes: number }> = [
    {
      name: 'old-style nameless fallback is named fallback',
      source: 'contract C { function() external payable {} }\n',
      minNodes: 3,
    },
    {
      name: 'inheritance arguments are not walked; the last path segment is the ancestor',
      source: 'contract C is A.B.Base(make(), 2), D {}\n',
      minNodes: 2,
    },
    {
      name: 'revert of a bare name in parentheses names that name',
      source: 'contract C { function f() public { revert(reason); } }\n',
      minNodes: 3,
    },
  ];

  for (const m of MICROS) {
    it(`micro: ${m.name}`, () => {
      assertParity(`micro/${m.name.replace(/[^a-z0-9]+/gi, '-')}.sol`, m.source, m.minNodes);
    });
  }

  // An event / error signature is `.slice(0, 200)` in UTF-16 units. Where the
  // cut splits a surrogate pair, JS keeps the lone high surrogate, which the
  // kernel's UTF-8 wire cannot carry; SQLite stores it as U+FFFD. The kernel
  // emits U+FFFD, so the stored rows are byte-identical (verify round 1,
  // finding 2). Pinned against node:sqlite itself, strings otherwise equal.
  it('a signature cut through a surrogate pair is stored as the reference stores it', () => {
    const source = fs.readFileSync(path.join(FIXTURE_DIR, 'solidity-surrogate-cut.sol'), 'utf8');
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('fixtures/solidity-surrogate-cut.sol', source, 'solidity');
    expect(viaKernel).not.toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('fixtures/solidity-surrogate-cut.sol', source, 'solidity');
    delete process.env.CODEGRAPH_KERNEL;

    // What SQLite stores for a JS string (UTF-8, a lone surrogate as U+FFFD).
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (s TEXT)');
    const stored = (s: string): string => {
      db.prepare('DELETE FROM t').run();
      db.prepare('INSERT INTO t (s) VALUES (?)').run(s);
      return (db.prepare('SELECT s FROM t').get() as { s: string }).s;
    };
    const asStored = (r: ExtractionResult): ExtractionResult => ({
      ...r,
      nodes: r.nodes.map((n) => (n.signature === undefined ? n : { ...n, signature: stored(n.signature) })),
    });

    const sigs = (r: ExtractionResult): Record<string, string | undefined> =>
      Object.fromEntries(r.nodes.filter((n) => n.kind === 'field').map((n) => [n.name, n.signature]));
    // The reference keeps a lone high surrogate for E and R, the whole pair for F.
    expect(sigs(viaWasm).E!.endsWith('/*\ud83d')).toBe(true);
    expect(sigs(viaWasm).R!.endsWith('/*\ud83d')).toBe(true);
    expect(sigs(viaWasm).F!.endsWith('/*\u{1F600}')).toBe(true);
    expect(sigs(viaKernel!).E!.endsWith('/*�')).toBe(true);
    expect(sigs(viaKernel!).R!.endsWith('/*�')).toBe(true);
    expect(sigs(viaKernel!).F).toBe(sigs(viaWasm).F);

    const k = canon(asStored(viaKernel!));
    const w = canon(asStored(viaWasm));
    expect(k.nodes).toEqual(w.nodes);
    expect(k.edges).toEqual(w.edges);
    expect(k.refs).toEqual(w.refs);
    // Storing changes nothing the kernel emitted: it is already as stored.
    expect(canon(viaKernel!)).toEqual(k);
    db.close();
  });

  // Nested call options (`f{value: 1}{value: 1}…()`) make each level's callee
  // the whole remaining chain: an arena of ~11·D²/2 bytes that aborted the
  // process at D = 200,000 (verify round 1, finding 1). The kernel defers once
  // its arena passes its budget, so the file gets the reference's own result;
  // shallow chains keep strict parity. Curried calls did the same until #3797.
  const fnWrap = (body: string): string => `contract C { function f() public { ${body} } }\n`;
  it('deep call-option chains defer instead of growing the arena, and deep curried ones stay small', () => {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    // Uncapped: about 200 MB of arena.
    expect(tryKernelExtract('deep/callopts.sol', fnWrap('f' + '{value: 1}'.repeat(6000) + '();'), 'solidity')).toBeNull();
    // A long chain's callee is stored as `(...)` and its last steps (#3797).
    expect(tryKernelExtract('deep/curried.sol', fnWrap('f' + '()'.repeat(12000) + ';'), 'solidity')).not.toBeNull();
  });

  it('shallow call-option and curried chains keep strict parity', () => {
    assertParity('deep/callopts-shallow.sol', fnWrap('f' + '{value: 1}'.repeat(300) + '();'), 3);
    assertParity('deep/curried-shallow.sol', fnWrap('f' + '()'.repeat(300) + ';'), 3);
    assertParity('deep/curried-shortened.sol', fnWrap('f' + '()'.repeat(1000) + ';'), 3);
    // Dotted option values: the instantiation name is found by position, not
    // by scanning each level's text (verification round 2, finding 2).
    assertParity('deep/dotted-callopts-shallow.sol', fnWrap('x = f' + '{value: a.b}'.repeat(300) + ';'), 3);
    assertParity('deep/mixed-callopts-shallow.sol', fnWrap('g(f' + '{value: a.b}{gas: /*c::d*/ 1}{value: x < y ? 1 : 2}'.repeat(100) + ');'), 3);
  });

  // A declaration's docstring is the run of comments right before it. The
  // kernel carries that run through its parent's child scan; asking tree-
  // sitter for each comment's previous sibling cost a scan of the parent per
  // comment, so 20,000 `///` lines before one function took 10.7 s against
  // the reference's 2.0 s (verification round 3, finding 1).
  const docRun = (): string => fs.readFileSync(path.join(FIXTURE_DIR, 'solidity-doc-run.sol'), 'utf8');
  it('comment runs: the docstring each declaration takes', () => {
    const result = assertParity('fixtures/solidity-doc-run.sol', docRun(), 20);
    const doc = (name: string): string | undefined => result.nodes.find((n) => n.name === name)?.docstring;
    expect(doc('freeFn')).toBe('A file-level run of line comments\nmixed with doc comments\nand a block comment');
    expect(doc('TWO')).toBe('belongs to TWO only');
    expect(doc('afterImport')).toBe('docs after an import');
    expect(doc('total')).toBe('A member run\nover three\ncomments');
    expect(doc('count')).toBe('trails the event, documents count');
    expect(doc('b')).toBe('second member\non two lines');
    expect(doc('undocumented')).toBeUndefined();
    expect(doc('noDocs')).toBeUndefined();
    expect(doc('g')).toMatch(/^library member, after a long run\n01\n/);
  });

  it('comment runs: CRLF and BOM parity', () => {
    assertParity('fixtures/solidity-doc-run.sol (crlf)', docRun().replace(/(?<!\r)\n/g, '\r\n'), 20);
    assertParity('fixtures/solidity-doc-run.sol (bom)', '﻿' + docRun(), 20);
  });

  it('a long comment run keeps parity and walks faster than the reference', () => {
    const run = '/// doc line\n'.repeat(5000);
    for (const [name, source] of [
      ['long-run/file.sol', `${run}function f() pure {}\n`],
      ['long-run/contract.sol', `contract C {\n${run}  function f() public pure {}\n  ${run.replace(/\/\/\/ (doc line)/g, '/* $1 */')}  uint x;\n}\n`],
    ] as const) {
      const t0 = performance.now();
      assertParity(name, source, 2);
      const both = performance.now() - t0;
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      delete process.env.CODEGRAPH_KERNEL;
      const t1 = performance.now();
      expect(tryKernelExtract(name, source, 'solidity')).not.toBeNull();
      const kernel = performance.now() - t1;
      // The kernel arm is a small part of the two arms together (it was five
      // sixths of it before the fix).
      expect(kernel, `${name}: kernel ${kernel.toFixed(0)} ms, both arms ${both.toFixed(0)} ms`).toBeLessThan(both / 2);
    }
  });

  it('files with parse errors are read by the kernel, with the reference\'s result', () => {
    // A file-level event is newer than the 2024 grammar: an ERROR node. The
    // kernel reads its UTF-16 tree, the reference's own (kernel-error-trees.md).
    const broken = 'event FileEvent(address indexed who);\ncontract C { function f() public {} }\n';
    const result = assertParity('src/Broken.sol', broken, 2);
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/Broken.sol', broken, 'solidity');
    delete process.env.CODEGRAPH_KERNEL;
    expect(result.errors).toEqual(viaWasm.errors);
    expect(result.nodes.some((n) => n.kind === 'file')).toBe(true);
  });
});
