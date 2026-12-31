/**
 * A Swift raw string with 128 or more `#` and more than one token, read the
 * same way on every platform (docs/design/kernel-error-trees.md, "Signed
 * characters").
 *
 * The Swift scanner saves the number of delimiters between tokens as four bytes.
 * Raw strings with interpolation or multiple lines exercise that saved state,
 * including counts whose bytes have the high bit set. A one-token raw string
 * is the control because it never saves the count.
 *
 * For each text, built from strings, LF and CRLF:
 * 1. the kernel's extraction runs in a child process, which must exit 0;
 * 2. the native UTF-16 tree is the wasm tree, node for node;
 * 3. the kernel's extraction equals the reference's in full objects, in
 *    emission order, errors included, or the kernel defers under Swift's
 *    policy (a tree with an error and a character outside ASCII: never here).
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
const FILE = 'Sources/Raw.swift';

const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');
// eslint-disable-next-line no-control-regex
const isAscii = (s: string): boolean => /^[\x00-\x7f]*$/.test(s);

/** A raw string with `n` `#` that is one token: the count is never saved (the control). */
function oneLine(n: number): string {
  const h = '#'.repeat(n);
  return `struct A {\n  let s = ${h}"plain text"${h}\n  func after() -> Int { return 1 }\n}\nfunc tail() {}\n`;
}

/** A raw string with `n` `#` and an interpolation: the count is saved between its tokens. */
function interpolation(n: number): string {
  const h = '#'.repeat(n);
  return (
    'struct B {\n' +
    '  func f(name: String) -> String {\n' +
    `    return ${h}"hello \\${h}(name) world"${h}\n` +
    '  }\n' +
    '  func after() -> Int { return 1 }\n' +
    '}\n' +
    'func tail() {}\n'
  );
}

/** A multi-line raw string with `n` `#` and an interpolation. */
function severalLines(n: number): string {
  const h = '#'.repeat(n);
  return (
    'struct C {\n' +
    `  let s = ${h}"""\n` +
    '    first "quoted" line\n' +
    `    second \\${h}(1 + 2) line\n` +
    `    """${h}\n` +
    '  func after() -> Int { return 1 }\n' +
    '}\n' +
    'func tail() {}\n'
  );
}

function nestedRaw(counts: readonly number[], multiline: boolean): string {
  let expression = '1';
  for (const count of [...counts].reverse()) {
    const h = '#'.repeat(count);
    const interpolated = `before \\${h}(${expression}) after`;
    expression = multiline
      ? `${h}"""\n      ${interpolated}\n      """${h}`
      : `${h}"${interpolated}"${h}`;
  }
  return `struct Nested {\n  func render() -> String {\n    return ${expression}\n  }\n  func after() -> Int { return 1 }\n}\nfunc tail() {}\n`;
}

const NESTED = [
  ['equal 128/128', [128, 128], false, 5],
  ['increasing 128/129', [128, 129], false, 5],
  ['decreasing 256/255', [256, 255], false, 5],
  ['multiline 255/255', [255, 255], true, 9],
  ['three levels 128/129/127', [128, 129, 127], false, 5],
] as const;

const COUNTS = [1, 127, 128, 129, 200, 255, 256, 257, 511, 512, 1000];
const TEXTS: Record<string, string> = {};
// Across both bounds of the low byte (127/128, 255/256), and counts whose low byte is 0x80 or more
// again above them (511: 0x1FF, 1000: 0x3E8) or under 0x80 (512: 0x200).
for (const n of COUNTS) {
  TEXTS[`one line, ${n} #`] = oneLine(n);
  TEXTS[`with an interpolation, ${n} #`] = interpolation(n);
  TEXTS[`over several lines, ${n} #`] = severalLines(n);
}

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
  const parser = getParser('swift');
  if (!parser) throw new Error('no wasm parser for swift');
  const tree = parseWithinBudget(parser, text, BUDGET_MS);
  if (!tree) throw new Error('the wasm parse of a swift text timed out');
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
    return extractFromSource(FILE, source, 'swift');
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = before;
  }
}

const names = (r: ExtractionResult): string[] => r.nodes.map((n) => `${n.kind}:${n.name}`);

describe('a Swift raw string with 128 or more # and more than one token', () => {
  let dir: string;
  let childScript: string;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['swift']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-swift-raw-'));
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
        `  const raw = kernel.extractFile(${JSON.stringify(FILE)}, text, "swift", Number(budget));`,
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
    const file = path.join(dir, 'Raw.swift');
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
    expect(kernel.debugTree('swift', source, 'utf16', BUDGET_MS), `${name}: the native UTF-16 tree is the wasm tree`).toBe(
      wasmDump(source)
    );

    process.env.CODEGRAPH_KERNEL_LANGS = 'swift';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(FILE, source, 'swift');
    if (viaKernel === null) {
      const errorTree = kernel.debugTree('swift', source, 'utf8', BUDGET_MS).startsWith('E');
      expect(errorTree && !isAscii(source), `${name}: the kernel defers only under Swift's policy`).toBe(true);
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
    const h128 = '#'.repeat(128);
    expect(TEXTS['one line, 128 #']).toContain(`let s = ${h128}"plain text"${h128}\n`);
    expect(TEXTS['with an interpolation, 128 #']).toContain(`return ${h128}"hello \\${h128}(name) world"${h128}\n`);
    expect(TEXTS['over several lines, 1000 #']).toContain(`    """${'#'.repeat(1000)}\n`);
    expect(Object.keys(TEXTS)).toHaveLength(33);
    for (const text of Object.values(TEXTS)) expect(isAscii(text)).toBe(true);
    // The low byte of each count the scanner saves: 0x80 or more catches a signed read.
    expect([128, 255, 511, 1000].map((n) => (n & 0xff) >= 0x80)).toEqual([true, true, true, true]);
    expect([127, 256, 512].map((n) => (n & 0xff) >= 0x80)).toEqual([false, false, false]);
  });

  describe.each([
    ['one line', ['struct:A', 'field:s'], 3, 5],
    ['with an interpolation', ['struct:B', 'method:f'], 5, 7],
    ['over several lines', ['struct:C', 'field:s'], 6, 8],
  ] as const)('the reference reads a raw string %s', (shape, declared, afterLine, tailLine) => {
    describe.each(['LF', 'CRLF'] as const)('with %s line endings', (ending) => {
      it.each(COUNTS)('preserves later declarations with %i #', (count) => {
        const text = TEXTS[`${shape}, ${count} #`]!;
        const source = ending === 'CRLF' ? crlf(text) : text;
        const result = viaReference(source);

        expect(names(result)).toEqual(['file:Raw.swift', ...declared, 'method:after', 'function:tail']);
        expect(result.errors).toEqual([]);
        expect(result.nodes.slice(-2)).toMatchObject([
          { name: 'after', startLine: afterLine, startColumn: 2, endLine: afterLine, endColumn: 34 },
          { name: 'tail', startLine: tailLine, startColumn: 0, endLine: tailLine, endColumn: 14 },
        ]);
        expect(wasmDump(source)).toMatch(/^C\n/);
      });
    });
  });

  describe.each(['LF', 'CRLF'] as const)('nested raw strings with %s line endings', (ending) => {
    it.each(NESTED)('%s preserves later declarations', (name, counts, multiline, afterLine) => {
      const text = nestedRaw(counts, multiline);
      const source = ending === 'CRLF' ? crlf(text) : text;
      const result = viaReference(source);

      expect(names(result)).toEqual(['file:Raw.swift', 'struct:Nested', 'method:render', 'method:after', 'function:tail']);
      expect(result.errors).toEqual([]);
      expect(result.nodes.slice(-2)).toMatchObject([
        { name: 'after', startLine: afterLine, startColumn: 2, endLine: afterLine, endColumn: 34 },
        { name: 'tail', startLine: afterLine + 2, startColumn: 0, endLine: afterLine + 2, endColumn: 14 },
      ]);
      expect(wasmDump(source)).toMatch(/^C\n/);
      if (kernelBuilt) expect(assertKernelHolds(name, source)).toBe('read');
    });
  });

  describe.skipIf(!kernelBuilt)('the kernel reads the text as the reference does', () => {
    for (const [name, text] of Object.entries(TEXTS)) {
      it(name, () => {
        expect(assertKernelHolds(name, text)).toBe('read');
        expect(assertKernelHolds(`${name} (CRLF)`, crlf(text))).toBe('read');
      });
    }
  });
});
