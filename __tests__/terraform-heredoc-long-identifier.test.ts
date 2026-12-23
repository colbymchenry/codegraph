/**
 * A Terraform heredoc whose identifier is 128 to 255 characters long, read the
 * same way on every platform (docs/design/kernel-error-trees.md, "Signed
 * characters").
 *
 * The Terraform scanner saves an open heredoc's identifier between tokens and
 * refuses to save one longer than `CHAR_MAX`, after which its state comes back
 * empty and the heredoc's end is not found: the tree has an error. `CHAR_MAX`
 * is 127 where `char` is signed (the WebAssembly build the reference runs,
 * macOS, Windows, x86-64 Linux) and 255 where it is unsigned (Linux ARM64).
 * There, before every C file of the kernel was compiled with `-fsigned-char`,
 * an identifier of 128 to 255 characters was saved natively and not in the
 * reference: the native tree was clean, the reference's had an error, and the
 * kernel read the file into a different graph, on an all-ASCII text. The
 * tests of those lengths failed on Linux ARM64 on that build and passed on
 * every other platform; they pass everywhere now.
 *
 * For each text, built from strings, LF and CRLF:
 * 1. the kernel's extraction runs in a child process, which must exit 0;
 * 2. the native UTF-16 tree is the wasm tree, node for node;
 * 3. the kernel's extraction equals the reference's in full objects, in
 *    emission order, errors included, or the kernel defers a tree with an
 *    error. Terraform is on policy Ascii: these texts are all ASCII, so the
 *    kernel reads each one, the ones whose tree has an error (an identifier
 *    of 128 characters or more) from its UTF-16 tree; only a text outside
 *    ASCII with an error defers.
 * The kernel half skips when no kernel binary is staged.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import { parseWithinBudget } from '../src/extraction/parse-budget';
import type { ExtractionResult } from '../src/types';

const DEFAULT_KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
// The loader takes CODEGRAPH_KERNEL_PATH first: the child loads the binary the test process does.
const KERNEL_PATH = process.env.CODEGRAPH_KERNEL_PATH || DEFAULT_KERNEL_PATH;
const kernelBuilt = fs.existsSync(KERNEL_PATH);
const BUDGET_MS = 10_000;
const FILE = 'main.tf';

const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

/** A heredoc opened with `op` and identifier `id`, closed, then an attribute and a resource after it. */
function heredoc(id: string, op = '<<'): string {
  return (
    'locals {\n' +
    `  text = ${op}${id}\n` +
    '    hello ${var.name}\n' +
    `    ${id}\n` +
    '  after = upper("x")\n' +
    '}\n' +
    'resource "aws_s3_bucket" "b" {\n' +
    '  bucket = local.after\n' +
    '}\n'
  );
}

const TEXTS: Record<string, string> = {};
// Across both bounds: 127 is saved everywhere, 128 to 255 only where `char` is unsigned, 256 nowhere.
for (const n of [100, 127, 128, 129, 200, 255, 256, 300]) {
  TEXTS[`<< with an identifier of ${n} characters`] = heredoc('E'.repeat(n));
  TEXTS[`<<- with an identifier of ${n} characters`] = heredoc('E'.repeat(n), '<<-');
}
TEXTS['two heredocs, the second with an identifier of 200 characters'] =
  heredoc('EOT') + heredoc(`DOC_${'x'.repeat(196)}`).replace('locals {', 'locals {\n  # second');
TEXTS['<<EOT (control)'] = heredoc('EOT');

/** Full objects, key order normalized, ROW ORDER KEPT; errors included. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[]; errors: string[] } {
  const s = (o: object): string => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => s(n)),
    edges: result.edges.map(s),
    refs: result.unresolvedReferences.map(s),
    errors: result.errors.map(s),
  };
}

/** The wasm parser's tree of `text`, one line per node, as the kernel's `debugTree` prints its own. */
function wasmDump(text: string): string {
  const parser = getParser('terraform');
  if (!parser) throw new Error('no wasm parser for terraform');
  const tree = parseWithinBudget(parser, text, BUDGET_MS);
  if (!tree) throw new Error('the wasm parse of a terraform text timed out');
  const out = [tree.rootNode.hasError ? 'E' : 'C'];
  const c = tree.walk();
  let depth = 0;
  for (;;) {
    const n = c.currentNode;
    const s = c.startPosition;
    const e = c.endPosition;
    out.push(
      `${depth} ${c.currentFieldId || 0} ${c.nodeTypeId} ${s.row}:${s.column}-${e.row}:${e.column} ` +
        `${c.nodeIsNamed ? 'n' : '-'}${c.nodeIsMissing ? 'm' : '-'}${n.isError ? 'e' : '-'}${n.hasError ? 'h' : '-'}${n.isExtra ? 'x' : '-'}`
    );
    if (c.gotoFirstChild()) {
      depth++;
      continue;
    }
    let done = false;
    for (;;) {
      if (c.gotoNextSibling()) break;
      if (!c.gotoParent()) {
        done = true;
        break;
      }
      depth--;
    }
    if (done) break;
  }
  c.delete();
  tree.delete();
  return out.join('\n') + '\n';
}

type DebugKernel = { debugTree(language: string, content: string, encoding: string, parseBudgetMs?: number): string };

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/** The reference's extraction (the wasm path), whatever the environment routes. */
function viaReference(source: string): ExtractionResult {
  const before = process.env.CODEGRAPH_KERNEL;
  process.env.CODEGRAPH_KERNEL = '0';
  try {
    return extractFromSource(FILE, source, 'terraform');
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = before;
  }
}

describe('a Terraform heredoc identifier of 128 to 255 characters', () => {
  let dir: string;
  let childScript: string;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['terraform']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tf-heredoc-'));
    childScript = path.join(dir, 'extract-native.cjs');
    fs.writeFileSync(
      childScript,
      [
        "'use strict';",
        'const fs = require("fs");',
        'const [kernelPath, file, budget] = process.argv.slice(2);',
        'const kernel = require(kernelPath);',
        'const text = fs.readFileSync(file, "utf8");',
        'try {',
        `  const raw = kernel.extractFile(${JSON.stringify(FILE)}, text, "terraform", Number(budget));`,
        '  const sizes = {};',
        '  for (const [k, v] of Object.entries(raw)) sizes[k] = v && v.length;',
        '  process.stdout.write("ok " + JSON.stringify(sizes) + "\\n");',
        '} catch (e) {',
        '  process.stdout.write("threw " + String(e && e.message) + "\\n");',
        '}',
        '',
      ].join('\n')
    );
  });

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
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

  /** The native extraction of `source` in a child process: its exit and the line it printed. */
  function extractInChild(source: string): { status: number | null; signal: string | null; line: string; stderr: string } {
    const file = path.join(dir, 'main.tf');
    fs.writeFileSync(file, source, 'utf8');
    const r = spawnSync(process.execPath, [childScript, KERNEL_PATH, file, String(BUDGET_MS)], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { status: r.status, signal: r.signal, line: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  }

  /** 1 to 3 for one text. */
  function assertKernelHolds(name: string, source: string): 'read' | 'deferred' {
    const child = extractInChild(source);
    expect(
      { status: child.status, signal: child.signal },
      `${name}: the native extraction ends normally (stderr: ${child.stderr.slice(0, 300)})`
    ).toEqual({ status: 0, signal: null });
    expect(child.line, `${name}: the child prints the kernel's result`).toMatch(/^(ok \{"meta":\d+,"nodes":\d+|threw defer: )/);

    const kernel = getKernel() as unknown as DebugKernel;
    expect(kernel, 'a kernel').not.toBeNull();
    expect(kernel.debugTree('terraform', source, 'utf16', BUDGET_MS), `${name}: the native UTF-16 tree is the wasm tree`).toBe(
      wasmDump(source)
    );

    process.env.CODEGRAPH_KERNEL_LANGS = 'terraform';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(FILE, source, 'terraform');
    if (viaKernel === null) {
      const errorTree = kernel.debugTree('terraform', source, 'utf8', BUDGET_MS).startsWith('E');
      expect(errorTree, `${name}: the kernel defers only a tree with an error`).toBe(true);
      expect(child.line, `${name}: the child saw the deferral`).toMatch(/^threw defer: parse tree contains errors/);
      return 'deferred';
    }
    expect(child.line, `${name}: the child read the text`).toMatch(/^ok /);
    const k = canon(viaKernel);
    const w = canon(viaReference(source));
    expect(k.nodes, `${name}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${name}: edges`).toEqual(w.edges);
    expect(k.refs, `${name}: refs`).toEqual(w.refs);
    expect(k.errors, `${name}: errors`).toEqual(w.errors);
    return 'read';
  }

  it('the texts have the shapes they are named for', () => {
    expect(TEXTS['<< with an identifier of 128 characters']).toContain(`text = <<${'E'.repeat(128)}\n`);
    expect(TEXTS['<<- with an identifier of 255 characters']).toContain(`text = <<-${'E'.repeat(255)}\n`);
    expect(TEXTS['two heredocs, the second with an identifier of 200 characters']).toContain(`<<DOC_${'x'.repeat(196)}\n`);
    // eslint-disable-next-line no-control-regex
    for (const text of Object.values(TEXTS)) expect(/^[\x00-\x7f]*$/.test(text)).toBe(true);
  });

  it('the reference loses a heredoc whose identifier is longer than 127 characters (the scanner\'s own bound)', () => {
    const names = (r: ExtractionResult): string[] => r.nodes.map((n) => `${n.kind}:${n.name}`);
    expect(names(viaReference(TEXTS['<< with an identifier of 127 characters']!))).toContain('constant:after');
    expect(names(viaReference(TEXTS['<< with an identifier of 128 characters']!))).not.toContain('constant:after');
  });

  describe.skipIf(!kernelBuilt)('the kernel reads the text as the reference does', () => {
    for (const [name, text] of Object.entries(TEXTS)) {
      it(name, () => {
        assertKernelHolds(name, text);
        assertKernelHolds(`${name} (CRLF)`, crlf(text));
      });
    }
  });
});
