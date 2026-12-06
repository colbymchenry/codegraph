/**
 * Kernel↔wasm ArkTS extraction parity.
 *
 * ArkTS is a dialect of the native TS/JS walker (codegraph-kernel/src/tsjs/,
 * `Variant::Arkts` and tsjs/arkts.rs). This asserts it produces the SAME
 * ExtractionResult as the wasm TreeSitterExtractor — nodes, edges and
 * unresolved refs as full objects, IN EMISSION ORDER (resolution reads refs
 * in row order, so an order change is a graph change) — over the checked-in
 * torture fixtures:
 *
 *  - torture.ets — `@Component` / `@Entry` / `@ComponentV2` structs with
 *    `@State` / `@Prop` / `@Link` / `@StorageLink('theme')` / `@Watch` members
 *    (the `decorators` list from both grammar positions), `export struct` and
 *    `export default struct`, `build()` trees with nested components and
 *    chained attributes (one node with repeated property/arguments pairs, the
 *    chain on the line after a closing `}`), `@Builder` / `@Extend` /
 *    `@Styles` functions and their dot-prefixed attribute refs,
 *    `.onClick(this.handler)` bindings, and plain TypeScript (a class, an
 *    interface, an enum, a type alias with members, imports, a re-export).
 *  - torture-ts.ets — TypeScript in an `.ets` file at every place the
 *    reference leaves ArkTS out of a TypeScript language set: no parameter
 *    defaults, no owned object literals or data members, no
 *    `export default {…}` / `module.exports` / `exports.x` / prototype
 *    members, no React / curried / declarator-bound locals, no fn-ref
 *    capture, and extractCall's generic path (no receiver peel, whole-text
 *    callees, the parenthesized-callee pattern with JS `\w`).
 *  - torture-shapes.ets — the detached-chain shapes (a leading-dot attribute
 *    and its arguments in the next statement, `this.onPick(this.pick)` read
 *    that way), the DSL's own member kind in a `@Lib.Builder(1)` decorator,
 *    decorator runs broken by a comment, member decorators that name nothing
 *    (`@ns.Prop`), decorated exports and async functions, and non-BMP text
 *    before the columns.
 *
 * CRLF variants are derived in memory so no checkout can normalize them away.
 * The full-repo sweep lives in scripts/kernel-parity.mjs; this suite keeps the
 * invariant in `npm test`. Skips when no kernel binary is staged;
 * CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold.test.ts).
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

/** Full objects with their keys sorted, in emission order (no sort of the rows). */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  const stable = (o: object) => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => stable(n)),
    edges: result.edges.map(stable),
    refs: result.unresolvedReferences.map(stable),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel ArkTS extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['arkts']);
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
    const viaKernel = tryKernelExtract(filePath, source, 'arkts');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'arkts');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaWasm;
  }

  const FIXTURES: Array<{ file: string; minNodes: number }> = [
    { file: 'torture.ets', minNodes: 50 },
    { file: 'torture-ts.ets', minNodes: 30 },
    { file: 'torture-shapes.ets', minNodes: 20 },
  ];

  for (const { file, minNodes } of FIXTURES) {
    const read = () => fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8').replace(/\r\n/g, '\n');

    it(`${file}: structs, decorators, the build() DSL, TypeScript`, () => {
      assertParity(`entry/src/main/ets/${file}`, read(), minNodes);
    });

    it(`${file} CRLF parity`, () => {
      assertParity(`entry/src/main/ets/crlf/${file}`, read().replace(/\n/g, '\r\n'), minNodes);
    });
  }

  it('the fixtures hold what they are there for (the wasm arm is the oracle)', () => {
    process.env.CODEGRAPH_KERNEL = '0';
    const ui = extractFromSource('ui.ets', fs.readFileSync(path.join(FIXTURE_DIR, 'torture.ets'), 'utf8'), 'arkts');
    const ts = extractFromSource('ts.ets', fs.readFileSync(path.join(FIXTURE_DIR, 'torture-ts.ets'), 'utf8'), 'arkts');
    delete process.env.CODEGRAPH_KERNEL;
    const index = ui.nodes.find((n) => n.kind === 'struct' && n.name === 'Index');
    expect(index?.decorators).toEqual(['Entry', 'Component']);
    expect(ui.nodes.find((n) => n.qualifiedName === 'Index::count')?.decorators).toEqual(['Watch', 'State']);
    const refs = ui.unresolvedReferences.map((r) => r.referenceName);
    expect(refs).toContain('.titleStyle');
    expect(refs).toContain('.layoutWeight');
    expect(refs).toContain('addFromInput');
    // No TypeScript-only shapes: no fn-refs, no owned members, no param defaults.
    expect(ts.unresolvedReferences.some((r) => r.referenceKind === 'function_ref')).toBe(false);
    expect(ts.nodes.some((n) => n.qualifiedName === 'api::load')).toBe(false);
    expect(ts.unresolvedReferences.some((r) => r.referenceName === 'buildNote')).toBe(false);
    expect(ts.unresolvedReferences.some((r) => r.referenceName === '.start')).toBe(true);
  });

  // Cheap pins for shapes a future grammar or reference change would move;
  // parity is the assertion, the wasm arm is the behavior oracle.
  const MICROS: Array<{ name: string; source: string; minNodes: number }> = [
    {
      name: 'decorators on an export statement and before it',
      source: '@Reusable\n@Component\nexport struct A {\n  build() {}\n}\n@Builder export function b() {}\n',
      minNodes: 3,
    },
    {
      name: 'a struct inside a function body',
      source: 'function make() {\n  @Component\n  struct Inner {\n    @State s: number = 1\n    build() { Text(String(this.s)) }\n  }\n  return 1;\n}\n',
      minNodes: 2,
    },
    {
      name: 'an initializer cut at a surrogate pair',
      source: `const LONG = '${'x'.repeat(96)}😀😀 and more';\n@Component\nstruct S {\n  @Prop p: string = LONG;\n  build() { Text(LONG) }\n}\n`,
      minNodes: 3,
    },
    {
      name: 'callees the generic path keeps whole',
      source: 'function f() {\n  (g)();\n  ( h )();\n  (　k　)();\n  (ü)();\n  a[0]();\n  (0, g)();\n  `x`.trim();\n  await g<T>(1);\n  void g<T>();\n}\n',
      minNodes: 2,
    },
    {
      name: 'an empty file',
      source: '',
      minNodes: 1,
    },
  ];

  for (const m of MICROS) {
    it(`micro: ${m.name}`, () => {
      assertParity(`micro/${m.name.replace(/[^a-z0-9]+/gi, '-')}.ets`, m.source, m.minNodes);
      assertParity(`micro/${m.name.replace(/[^a-z0-9]+/gi, '-')}-crlf.ets`, m.source.replace(/\n/g, '\r\n'), m.minNodes);
    });
  }

  it('files with parse errors are read by the kernel at parity; outside ASCII they defer to the wasm extractor', () => {
    // A tree with an error is parsed again as UTF-16, the reference's own tree
    // (policy Ascii: only an all-ASCII text; docs/design/kernel-error-trees.md).
    const broken = 'function plain() {\n  Column() { Text(\'x\') }.width(1)\n}\n';
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('src/Broken.ets', broken, 'arkts');
    expect(viaKernel).not.toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/Broken.ets', broken, 'arkts');
    delete process.env.CODEGRAPH_KERNEL;
    expect(viaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
    expect(canon(viaKernel!)).toEqual(canon(viaWasm));
    expect(viaKernel!.errors).toEqual(viaWasm.errors);

    // The same with a character outside ASCII: deferred, served by the wasm path.
    const wide = 'function plain() {\n  Column() { Text(\'é\') }.width(1)\n}\n';
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    expect(tryKernelExtract('src/BrokenWide.ets', wide, 'arkts')).toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const wideViaWasm = extractFromSource('src/BrokenWide.ets', wide, 'arkts');
    delete process.env.CODEGRAPH_KERNEL;
    expect(wideViaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
  });
});
