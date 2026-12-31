/**
 * Kernel↔wasm Nix extraction parity (milestone 1 of the all-Rust engine).
 *
 * Asserts the native walker (codegraph-kernel/src/nix.rs) produces the SAME
 * ExtractionResult as the wasm TreeSitterExtractor — nodes, edges and
 * unresolved refs, full objects, in emission order — over the checked-in
 * torture fixtures: torture.nix (every visitNode-hook branch — curried/
 * formals/`@` function signatures and the comment-after-colon quirk,
 * initSignature at 99/100/>100 UTF-16 units, dotted/quoted/interpolated
 * attrpaths, the isExported matrix across let/rec/let-attrset/nested sets,
 * inherit and inherit-from incl. the comment-as-variable quirk, the import
 * zoo, the callPackage zoo, module `imports`/`modules` lists, same-line
 * duplicate ids) and torture-toplevel.nix (a call as the file's expression,
 * UTF-16 columns after emoji, a long curried apply chain), plus CRLF and BOM
 * variants derived in memory (#1329) and a broken file read by the kernel.
 *
 * The full-repo sweep lives in scripts/kernel-parity.mjs (nix-darwin /
 * home-manager / nixpkgs for the §5 gate); this suite keeps the invariant
 * alive in `npm test`. Skips when no kernel binary is staged;
 * CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold).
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

/** Full objects, ORDER kept: emission order is DB rowid order downstream. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel Nix extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['nix']);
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
    const viaKernel = tryKernelExtract(filePath, source, 'nix');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'nix');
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

  it('torture fixture: hook branches, import and callPackage zoos, isExported matrix', () => {
    const result = assertParity('fixtures/torture.nix', read('torture.nix'), 100);

    // Pin the Nix-distinctive quirks on the KERNEL arm so both arms drifting
    // together can't silently lose them (nix checklist §The visitNode hook).
    const node = (kind: string, name: string) => result.nodes.find((n) => n.kind === kind && n.name === name);
    // A comment between a curried `x:` and the body keeps the colon.
    expect(node('function', 'commented')?.signature).toBe('(x: # trailing comment after colon)');
    // A comment inside an `inherit` list is minted as a variable.
    expect(node('variable', '# inline comment')).toBeTruthy();
    // Returned-set members are exported, let bindings are not.
    expect(node('function', 'topFn')?.isExported).toBe(true);
    expect(node('function', 'helper')?.isExported).toBe(false);
    // callPackage emits its calls ref, then the file import, at the outer apply.
    const refs = result.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName} ${r.line}:${r.column}`);
    const at = refs.indexOf('calls callPackage 43:9');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(refs[at + 1]).toBe('imports ./pkgs/a.nix 43:9');
    // Formal defaults are never visited: no ref for the module header's mkDefault.
    expect(refs.some((r) => r.startsWith('calls mkDefault'))).toBe(false);
    // No Nix node ever carries a docstring.
    expect(result.nodes.every((n) => n.docstring === undefined)).toBe(true);
  });

  it('top-level call fixture: exported attrsets in arguments, UTF-16 columns, apply chains', () => {
    const result = assertParity('fixtures/torture-toplevel.nix', read('torture-toplevel.nix'), 15);
    const wrap = result.unresolvedReferences.find((r) => r.referenceName === 'wrap');
    // Two emoji (2 UTF-16 units each) and an é before the call on its line.
    expect(wrap?.column).toBe(55);
    // `f a b c d e (g 1) (h 2)` is ONE calls ref at the outermost apply.
    expect(result.unresolvedReferences.filter((r) => r.referenceName === 'f')).toHaveLength(1);
  });

  // CRLF variant — the shape every Windows autocrlf checkout has. Derived in
  // memory so no platform or editor can silently normalize it away. Multi-line
  // signatures keep `\r\n`, and a `#` comment node's range includes the `\r`.
  it.each(['torture.nix', 'torture-toplevel.nix'])('%s CRLF parity', (name) => {
    const crlf = read(name).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    assertParity(`fixtures/${name} (crlf)`, crlf, 15);
  });

  it.each(['torture.nix', 'torture-toplevel.nix'])('%s BOM parity', (name) => {
    assertParity(`fixtures/${name} (bom)`, '﻿' + read(name), 15);
  });

  it('files with parse errors are read by the kernel, as the reference reads them', () => {
    // `a = ;` is a MISSING-node incomplete (genuinely broken). Nix is on the
    // error-tree policy All: the kernel parses it again as UTF-16, the
    // reference's own tree, and reads that (kernel-error-tree-parity.test.ts).
    const broken = '{ a = ; b = f 1; }\n';
    const result = assertParity('src/broken.nix', broken, 1);
    expect(result.nodes.some((n) => n.kind === 'file')).toBe(true);
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/broken.nix', broken, 'nix');
    delete process.env.CODEGRAPH_KERNEL;
    expect(result.errors).toEqual(viaWasm.errors);
  });
});
