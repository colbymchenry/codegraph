/**
 * A bare `\x` or `\u` in a JavaScript template string (#3807).
 *
 * A tagged template may hold an escape that is invalid in a string (ES2018,
 * "template literal revision"): String.raw`\usepackage`. tree-sitter-javascript
 * 0.25.0 rejected it, so the template became an ERROR and the String.raw call
 * was lost. The vendored grammar (docs/grammars/tree-sitter-javascript.md) takes
 * it in template strings only. Both engines parse the same tables, so the wasm
 * parser, the kernel's tree and both extractions must agree.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Node } from 'web-tree-sitter';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages, getParser } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const FIXTURES = path.join(__dirname, 'fixtures', 'js-syntax');
const CASES = [
  ['tagged-template-invalid-escape.js', 'javascript'],
  ['tagged-template-invalid-escape.jsx', 'jsx'],
] as const;
type Lang = (typeof CASES)[number][1];

const kernelBuilt = fs.existsSync(path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds',
  `${process.platform}-${process.arch}`, 'codegraph-kernel.node'));

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['javascript', 'jsx']);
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

function read(file: string): string {
  return fs.readFileSync(path.join(FIXTURES, file), 'utf8').replace(/\r\n/g, '\n');
}

function parse(language: Lang, src: string): Node {
  return getParser(language)!.parse(src)!.rootNode;
}

function viaWasm(file: string, src: string, language: Lang): ExtractionResult {
  process.env.CODEGRAPH_KERNEL = '0';
  try {
    return extractFromSource(`src/${file}`, src, language);
  } finally {
    delete process.env.CODEGRAPH_KERNEL;
  }
}

function viaKernel(file: string, src: string, language: Lang): ExtractionResult {
  process.env.CODEGRAPH_KERNEL_LANGS = 'all';
  delete process.env.CODEGRAPH_KERNEL;
  const result = tryKernelExtract(`src/${file}`, src, language);
  expect(result, `the kernel deferred ${file}`).not.toBeNull();
  return result!;
}

function calls(result: ExtractionResult): string[] {
  return result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName);
}

function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  const s = (o: object) => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => s(n)).sort(),
    edges: result.edges.map(s).sort(),
    refs: result.unresolvedReferences.map(s).sort(),
  };
}

const EXPECTED_CALLS = ['String.raw', 'tag', 'latex'];

describe('bare \\x / \\u escapes in JavaScript templates (#3807)', () => {
  it.each(CASES)('%s: the wasm parser reads every template without an ERROR', (file, language) => {
    const root = parse(language, read(file));
    expect(root.hasError).toBe(false);
    const escapes = root.descendantsOfType('escape_sequence').map((n) => n.text);
    expect(escapes).toEqual(expect.arrayContaining(['\\u', '\\x', '\\x41', '\\u0041', '\\u{1F600}']));
  });

  it.each(CASES)('%s: the wasm extraction keeps the String.raw and tag calls', (file, language) => {
    const result = viaWasm(file, read(file), language);
    expect(calls(result)).toEqual(expect.arrayContaining(EXPECTED_CALLS));
    expect(result.nodes.filter((n) => n.kind === 'function').map((n) => n.name))
      .toEqual(expect.arrayContaining(['latex', 'partial', 'valid', 'cont']));
  });

  it.each(['javascript', 'jsx'] as const)('%s: one line, String.raw`\\usepackage` is a call edge', (language) => {
    const src = 'export function f() {\n  return String.raw`\\usepackage \\x41`;\n}\n';
    const root = parse(language, src);
    expect(root.hasError).toBe(false);
    expect(root.descendantsOfType('escape_sequence').map((n) => n.text)).toEqual(['\\u', '\\x41']);
    expect(calls(viaWasm('a.js', src, language))).toContain('String.raw');
  });

  it.each(['javascript', 'jsx'] as const)('%s: a string still rejects a bare \\u or \\x, recovered as before', (language) => {
    // The bare escape is a template-only token that error recovery never
    // reads, so a broken string keeps the tree it had before the patch.
    for (const src of ['const s = "\\u";', "const s = '\\x';", "x = '\\u00'", 'require("\\u{}/a"); require("./c");']) {
      const root = parse(language, src);
      expect(root.hasError, src).toBe(true);
      expect(root.descendantsOfType('escape_sequence').map((n) => n.text), src).toEqual([]);
    }
    expect(parse(language, "x = '\\u00'").child(0)!.type).toBe('expression_statement');
  });

  it.skipIf(!kernelBuilt).each(CASES)('%s: the kernel parses it clean and extracts what the wasm path does', (file, language) => {
    const kernel = getKernel() as unknown as {
      debugTree(language: string, content: string, encoding: string, parseBudgetMs?: number): string;
    };
    for (const ending of ['\n', '\r\n']) {
      const src = read(file).replace(/\n/g, ending);
      expect(kernel.debugTree(language, src, 'utf8', 10_000).startsWith('C'), 'a clean native tree').toBe(true);
      const native = viaKernel(file, src, language);
      expect(calls(native)).toEqual(expect.arrayContaining(EXPECTED_CALLS));
      const k = canon(native);
      const w = canon(viaWasm(file, src, language));
      expect(k.nodes).toEqual(w.nodes);
      expect(k.edges).toEqual(w.edges);
      expect(k.refs).toEqual(w.refs);
    }
  });
});
