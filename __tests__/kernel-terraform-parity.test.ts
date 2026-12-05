/**
 * Kernel↔wasm Terraform / OpenTofu extraction parity (kernel port milestone 1).
 *
 * Asserts the native walker (codegraph-kernel/src/terraform.rs) produces the
 * SAME ExtractionResult as the wasm TreeSitterExtractor: nodes, edges and
 * unresolved refs compared as full objects IN EMISSION ORDER (a different
 * order changes DB rowids, and resolution iterates refs in rowid order).
 *
 * torture.tf covers every branch of the terraform.ts visitNode hook: the
 * declaration blocks (resource / data / module / variable / output /
 * provider, with alias), locals, the silent `terraform {}` block, the
 * file-anchored moved / import / removed / assert blocks, unrecognized blocks
 * walked into (check, a labeled locals, a nested resource), the reference
 * shapes (var / local / module with its `:output` and `:remote-output`
 * scoped twins / data / resource chains through index, legacy index and
 * splats; built-in heads), the breadth-first emission order, provider
 * selection and `providers` maps, module wiring, and the header quirks (a
 * comment ending the label run, `${…}` and escapes kept in a label), and
 * reference chains read as their later named siblings (a comment inside a
 * chain, parentheses, index and splat steps — the kernel reads them from the
 * parent's child list, the reference with nextNamedSibling). The
 * variable-definitions file pins the `.tfvars` file-level `var.` refs (an
 * attribute inside an unrecognized block is not one) and the case-sensitive
 * suffix check. CRLF and BOM variants are derived in memory
 * (#1329), so no checkout can normalize them away. A file with a parse error
 * is read at parity too (policy Ascii), with its defer pin outside ASCII.
 *
 * The full-repo sweep lives in scripts/kernel-parity.mjs; this suite keeps the
 * invariant alive in `npm test`. Skips when no kernel binary is staged;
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

/** Full objects in emission order — only the wall-clock timestamp is dropped. */
function ordered(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel Terraform extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['terraform']);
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
    const viaKernel = tryKernelExtract(filePath, source, 'terraform');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'terraform');
    delete process.env.CODEGRAPH_KERNEL;

    const k = ordered(viaKernel!);
    const w = ordered(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaKernel!.errors).toEqual(viaWasm.errors);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  const torture = (): string => fs.readFileSync(path.join(FIXTURE_DIR, 'torture.tf'), 'utf8');
  const tfvars = (): string => fs.readFileSync(path.join(FIXTURE_DIR, 'torture.tfvars'), 'utf8');

  it('torture fixture: every hook branch, reference shape and header quirk', () => {
    const result = assertParity('fixtures/torture.tf', torture(), 50);
    const nodes = result.nodes;
    const refs = result.unresolvedReferences;
    const refNames = refs.map((r) => r.referenceName);

    // Pin the Terraform-distinctive quirks on the KERNEL arm so both arms
    // drifting together can't silently lose them (checklist §Quirks).
    // Breadth-first order: a for-expression's body ref precedes its collection's.
    const ids = refNames.indexOf('s.id');
    expect(ids).toBeGreaterThanOrEqual(0);
    expect(refNames[ids + 1]).toBe('aws_subnet.private');
    // The scoped module twins, and their suppression in moved/assert blocks.
    expect(refNames).toContain('module.vpc:output.vpc_id');
    expect(refNames).toContain('module.vpc:remote-output.subnet_ids');
    const fileId = nodes[0]!.id;
    expect(refs.filter((r) => r.fromNodeId === fileId).every((r) => !r.referenceName.includes(':'))).toBe(true);
    // `alias` is the first string literal anywhere in the attribute.
    expect(nodes.some((n) => n.kind === 'namespace' && n.name === 'computed.fromcall')).toBe(true);
    // Only the first `provider` attribute selects a configuration.
    expect(refNames).toContain('provider.aws.first');
    expect(refNames).not.toContain('provider.aws.second');
    // A comment between a block's type and its labels: the block mints nothing.
    expect(nodes.some((n) => n.name.startsWith('commented'))).toBe(false);
    // A label keeps `${…}` and escapes verbatim.
    expect(nodes.some((n) => n.name === 'k${var.l}m.interp_label')).toBe(true);
    expect(nodes.some((n) => n.name === 'o\\"p.escaped_label')).toBe(true);
    // Unrecognized blocks are walked: their nested blocks mint at file scope.
    expect(nodes.find((n) => n.name === 'nested.res')).toBeTruthy();
    expect(nodes.find((n) => n.qualifiedName === 'local.inner')).toBeTruthy();
    // isExported: set true for variable/output, false for other declarations, unset for locals.
    expect(nodes.find((n) => n.qualifiedName === 'output.vpc_id')?.isExported).toBe(true);
    expect(nodes.find((n) => n.qualifiedName === 'module.vpc')?.isExported).toBe(false);
    expect(nodes.find((n) => n.qualifiedName === 'local.name')?.isExported).toBeUndefined();
    // UTF-16 columns: two emoji before the interpolation count four units.
    expect(refs.find((r) => r.referenceName === 'var.emoji_tail')?.column).toBe(19);
    // Reference chains are the variable_expr's later named siblings (the
    // kernel reads its parent's child list, the reference nextNamedSibling):
    // index and splat steps are skipped, a comment among them ends the chain.
    expect(refNames).toContain('module.m:remote-output.x');
    const refsOf = (name: string): string[] => {
      const node = nodes.find((n) => n.name === name);
      expect(node, name).toBeTruthy();
      return refs.filter((r) => r.fromNodeId === node!.id).map((r) => r.referenceName);
    };
    expect(refsOf('aws_x.chain')).not.toContain('provider.aws.east');
    expect(refsOf('aws_x.chain2')).toEqual(['provider.aws.paren']);
    expect(refsOf('aws_x.chain3')).toEqual([]);
    expect(refsOf('chainprov')).toEqual([
      'provider.aws.east',
      'provider.aws.paren',
      'var.i',
      'module.chainprov:file',
      'module.chainprov:var.input',
    ]);
  });

  // CRLF variant — the shape every Windows autocrlf checkout has (#1329).
  it('torture fixture CRLF parity', () => {
    const crlf = torture().replace(/(?<!\r)\n/g, '\r\n');
    assertParity('fixtures/torture.tf (crlf)', crlf, 50);
  });

  it('torture fixture BOM parity', () => {
    assertParity('fixtures/torture.tf (bom)', '﻿' + torture(), 50);
  });

  it('OpenTofu .tofu files take the same walker', () => {
    assertParity('fixtures/torture.tofu', torture(), 50);
  });

  it('.tfvars: top-level assignments reference the root variables from the file', () => {
    const result = assertParity('envs/torture.tfvars', tfvars(), 2);
    const fileId = result.nodes[0]!.id;
    const fileRefs = result.unresolvedReferences.filter((r) => r.fromNodeId === fileId).map((r) => r.referenceName);
    expect(fileRefs).toEqual(['var.region', 'var.cidr', 'var.tags', 'var.list']);
    // The assignment subtree is consumed: `var.ignored` / `local.b` are never read.
    expect(result.unresolvedReferences.some((r) => r.referenceName === 'var.ignored')).toBe(false);
  });

  it('.tfvars CRLF parity', () => {
    // The path must keep its `.tfvars` suffix for the file-level branch.
    const result = assertParity('envs/crlf.tfvars', tfvars().replace(/(?<!\r)\n/g, '\r\n'), 2);
    expect(result.unresolvedReferences.some((r) => r.referenceName === 'var.list')).toBe(true);
  });

  it('the .tfvars check is case-sensitive on the path (a reference quirk)', () => {
    // detectLanguage lowercases the extension, so `.TFVARS` routes to
    // terraform, but terraform.ts checks `filePath.endsWith('.tfvars')`.
    const result = assertParity('envs/TORTURE.TFVARS', tfvars(), 2);
    expect(result.unresolvedReferences.some((r) => r.referenceName === 'var.region')).toBe(false);
  });

  // Terraform is on policy Ascii (docs/design/kernel-error-trees.md): an all-ASCII file with a
  // parse error is read by the kernel at parity, errors included; the same file with a character
  // outside ASCII still defers (recovery is encoding-dependent there).
  it('files with parse errors are read at parity; outside ASCII they defer', () => {
    const broken = 'variable "ok" {}\nresource "a" "b" {\n  x = \n';
    assertParity('src/broken.tf', broken, 2);
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('src/broken.tf', broken, 'terraform');
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/broken.tf', broken, 'terraform');
    delete process.env.CODEGRAPH_KERNEL;
    expect(viaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
    expect(viaKernel!.errors, 'errors').toEqual(viaWasm.errors);
    // The same text with a character outside ASCII defers.
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    const wide = `${broken}# é\n`;
    expect(wide).not.toBe(broken);
    expect(tryKernelExtract('src/broken-wide.tf', wide, 'terraform')).toBeNull();
  });
});
