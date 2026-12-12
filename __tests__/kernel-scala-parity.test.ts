/**
 * Kernel↔wasm Scala extraction parity (R7b batch 4 of the kernel migration).
 *
 * Asserts the native walker (codegraph-kernel/src/scala.rs) produces the SAME
 * ExtractionResult as the wasm TreeSitterExtractor — nodes, edges, and
 * unresolved refs compared as canonicalized multisets — over the checked-in
 * fixtures (torture.scala: first-segment imports, defs-as-methods with the
 * top-level function fallback, curried/type-params-first signatures, the
 * val/var hook with object-vs-class kinds and initializer invisibility,
 * companion pairs sharing a QN namespace, the bodiless-header asymmetry,
 * enum cases at case-node positions with invisible tails, extends
 * with-chains, `@deprecated(args)` decorates, the #750 capitalized-chain
 * re-encode, literal-receiver silence, static reads incl. the write-LHS
 * emission, nested-def invisibility with body-local classes extracting
 * fully; TortureDocs: scaladoc retention + the CRLF `\r` pin; TortureVref:
 * value-ref targets, shadow prune, interpolation reads, the last-wins
 * mis-target; TortureFnref: all five capture channels + var-init
 * non-capture + eta expansion; TortureGiven/TortureExt: the anon-body and
 * extension leak asymmetries — the port's likeliest regression sites;
 * TortureIndent: Scala-3 indentation syntax through the external scanner;
 * TortureMisc: package objects/braced packages/self-types/super-ctor args/
 * unicode columns; TortureScript.sc: top-level statements from the FILE)
 * and their CRLF variants (derived in-memory — #1329), plus MISSING-only and
 * real-error parity pins (each with its defer pin outside ASCII) and the
 * #1823 grammar-bump pins.
 *
 * The full-repo sweeps live in scripts/kernel-parity.mjs (os-lib/cats +
 * scala3 compiler/src + library/src with --max-deferral 0.3); this suite
 * keeps the invariant alive in `npm test`. Skips when no kernel binary is
 * staged; CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure.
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

describe.skipIf(!kernelBuilt)('kernel Scala extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['scala']);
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

  function assertParity(filePath: string, source: string, minNodes = 2): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'scala');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'scala');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  const FIXTURES = [
    ['torture.scala', 40],
    ['ScalaCompanions.scala', 14],
    ['TortureDocs.scala', 3],
    ['TortureVref.scala', 4],
    ['TortureFnref.scala', 4],
    ['TortureGiven.scala', 3],
    ['TortureExt.scala', 1],
    ['TortureIndent.scala', 3],
    ['TortureMisc.scala', 4],
    ['TortureScript.sc', 1],
  ] as const;

  for (const [file, minNodes] of FIXTURES) {
    it(`${file}: parity`, () => {
      const src = fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8');
      assertParity(`fixtures/${file}`, src, minNodes);
    });

    it(`${file}: CRLF parity`, () => {
      const src = fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8');
      const crlf = src.replace(/(?<!\r)\n/g, '\r\n');
      assertParity(`fixtures/${file} (crlf)`, crlf, minNodes);
    });
  }

  it.each(['LF', 'CRLF'])('companion kinds and method ownership (%s)', (eol) => {
    let source = fs.readFileSync(path.join(FIXTURE_DIR, 'ScalaCompanions.scala'), 'utf8');
    if (eol === 'CRLF') source = source.replace(/\n/g, '\r\n');
    const result = assertParity('ScalaCompanions.scala', source, 14);
    for (const [owner, method] of [
      ['ObjectFirst', 'create'], ['TraitFirst', 'factory'], ['Live', 'run'], ['Local', 'localMethod'],
    ]) {
      const obj = result.nodes.find((n) => n.kind === 'module' && n.name === owner)!;
      const member = result.nodes.find((n) => n.kind === 'method' && n.name === method)!;
      expect(obj).toBeDefined();
      expect(member).toBeDefined();
      expect(result.edges.some((e) => e.kind === 'contains' && e.source === obj.id && e.target === member.id)).toBe(true);
    }
    expect(result.nodes.some((n) => n.kind === 'class' && n.name === 'ObjectFirst')).toBe(true);
    expect(result.nodes.some((n) => n.kind === 'trait' && n.name === 'TraitFirst')).toBe(true);
    expect(result.nodes.some((n) => n.kind === 'module' && n.name === 'Empty')).toBe(true);
  });

  it('torture pins: import first-segment names, companion pairs, value-ref edges', () => {
    const src = fs.readFileSync(path.join(FIXTURE_DIR, 'torture.scala'), 'utf8');
    const result = assertParity('fixtures/torture.scala', src, 40);
    // Imports are named the FIRST path segment.
    const imports = result.nodes.filter((n) => n.kind === 'import');
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((n) => !n.name.includes('.'))).toBe(true);
    // No namespace node, ever (package headers ignored).
    expect(result.nodes.some((n) => n.kind === 'namespace')).toBe(false);
    // Value-ref edges exist and are metadata-tagged.
    expect(result.edges.some((e) => e.kind === 'references' && e.metadata?.valueRef === true)).toBe(
      true
    );
  });

  // Since the kernel reads Scala trees with errors (policy Ascii,
  // docs/design/kernel-error-trees.md), a broken all-ASCII file is the kernel's
  // and equals the reference, its errors too; the same text with a character
  // outside ASCII still defers.
  const withWide = (s: string): string => `${s}// é\n`;
  function assertErrorsParity(filePath: string, source: string): void {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'scala');
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'scala');
    delete process.env.CODEGRAPH_KERNEL;
    expect(viaKernel!.errors, `${filePath}: errors`).toEqual(viaWasm.errors);
  }

  it('a hasError flag without ERROR nodes (MISSING-only tree) is read at parity; outside ASCII it defers', () => {
    // A tree whose only defect is a MISSING node: hasError is true, yet there
    // is no ERROR node to find. The kernel reads it as the reference does.
    const missingOnly = 'object O { val x = }\n';
    assertParity('src/missing.scala', missingOnly, 1);
    assertErrorsParity('src/missing.scala', missingOnly);
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/missing.scala', missingOnly, 'scala');
    delete process.env.CODEGRAPH_KERNEL;
    expect(viaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
    // The same tree with a character outside ASCII defers on the FLAG.
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    expect(withWide(missingOnly)).not.toBe(missingOnly);
    expect(tryKernelExtract('src/missing-wide.scala', withWide(missingOnly), 'scala')).toBeNull();
  });

  it('real parse errors are read at parity; outside ASCII they defer', () => {
    const broken = 'class A {\n  def f( = 1\n}\n';
    assertParity('src/broken.scala', broken, 1);
    assertErrorsParity('src/broken.scala', broken);
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtract('src/broken-wide.scala', withWide(broken), 'scala')).toBeNull();
  });

  it('Scala 3 syntax the old grammar pin rejected now parses on both paths', () => {
    // Capture-checking `^` and given-with bodies were parse errors under the
    // master@0aca5d0a6f pin and deferred to wasm; v0.26.2 reads them (#1823).
    assertParity('src/capture.scala', 'def f(x: List[Int]^): Int = 1\n', 2);
    assertParity('src/given.scala', 'trait C\ngiven x: C with { def y = 1 }\n', 2);
  });

  it('keeps every parent after a parent with several argument lists (#1823)', () => {
    const src = [
      'class MExtAgreement(agreement: Agreement, ext: Ext)(implicit qs: QueryService)',
      '  extends MAgreement(agreement)(qs) with ExtAgreement with Other {',
      '  def foo: Int = 1',
      '}',
      '',
    ].join('\n');
    const result = assertParity('src/agreement.scala', src, 3);
    const parents = result.unresolvedReferences
      .filter((r) => r.referenceKind === 'extends' || r.referenceKind === 'implements')
      .map((r) => r.referenceName)
      .sort();
    expect(parents).toEqual(['ExtAgreement', 'MAgreement', 'Other']);
  });
});
