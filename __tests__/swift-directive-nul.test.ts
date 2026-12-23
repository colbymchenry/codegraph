/**
 * A NUL character right after `#if`, `#elseif`, `#else` or `#endif` in Swift
 * (docs/grammars/tree-sitter-swift.md, "What the patch fixes").
 *
 * tree-sitter-swift 0.7.4's scanner matched a directive word against a string
 * literal and, at the word's terminator, recorded the match; when the next
 * character was a NUL (or the end of the file) it equalled that terminator, so
 * the word stayed a candidate, the lexer stepped over the NUL and the scanner
 * went on matching the bytes past the end of the literal against the text.
 * What sat there depended on how the build laid out its strings, so the token
 * did too. On Windows (MSVC, ARM64) the native kernel took the NUL into the
 * directive's token (`#endif\0` was seven columns, a clean tree) where the
 * wasm parser ended it at the word, with an error at the NUL. On macOS most of
 * these texts read alike in both engines, but the wasm parser read `#elseif`, a
 * NUL and `#endif` as one fourteen-column token, and the native parser read
 * `#if`, a NUL and `else` as one token. The scanner now stops a word at its
 * terminator, in the kernel and in the wasm alike (upstream's commit 0c5444e4,
 * in no release yet, carried in the patch).
 *
 * A test that only compared the two engines would pass wherever both builds
 * happen to lay their strings out alike, so this test also PINS the tree: every
 * directive token in the native trees and in the wasm tree ends where its word
 * ends, and the one before the NUL ends at the NUL.
 *
 * For each text, built from strings (LF and CRLF):
 * 1. the native UTF-16 tree is the wasm tree, node for node;
 * 2. in the wasm tree and the native UTF-8 and UTF-16 trees, every `#if`,
 *    `#elseif`, `#else` and `#endif` token is as long as its word, and one of
 *    them ends right at the NUL;
 * 3. the kernel's extraction equals the reference's in full objects, in
 *    emission order, errors included.
 * The kernel half skips when no kernel binary is staged.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import { parseWithinBudget } from '../src/extraction/parse-budget';
import type { ExtractionResult } from '../src/types';

const KERNEL_PATH =
  process.env.CODEGRAPH_KERNEL_PATH ||
  path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH);
const BUDGET_MS = 10_000;

const NUL = '\u0000';
const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

const WORDS = ['if', 'elseif', 'else', 'endif'] as const;
type Word = (typeof WORDS)[number];

/**
 * A text with `#<word>` followed by `after`, in a block where that directive belongs.
 * `after` starts with the NUL (or is what a control puts there instead); `rest` is the
 * directive's own line after it (a condition, or code).
 */
function block(word: Word, after: string): string {
  switch (word) {
    case 'if':
      return `let z = 0\n#if${after}`;
    case 'elseif':
      return `#if A\nlet a = 1\n#elseif${after}`;
    case 'else':
      return `#if A\nlet a = 1\n#else${after}`;
    case 'endif':
      return `#if A\nlet a = 1\n#endif${after}`;
  }
}

/** What the rest of the file is after the directive's line, for the directives that leave a block open. */
function tail(word: Word): string {
  return word === 'endif' ? 'let b = 2\n' : 'let a = 2\n#endif\n';
}

/** The condition or code a directive line carries after its word. */
function onTheLine(word: Word): string {
  if (word === 'if' || word === 'elseif') return 'B';
  return 'let c = 3';
}

type Case = { name: string; text: string; nulAt: { row: number; column: number } | null };

const CASES: Case[] = [];
function at(text: string, index: number): { row: number; column: number } {
  const before = text.slice(0, index);
  const row = before.split('\n').length - 1;
  return { row, column: index - (before.lastIndexOf('\n') + 1) };
}
function add(name: string, text: string, nul: boolean): void {
  for (const [suffix, t] of [['', text], [' (CRLF)', crlf(text)]] as const) {
    CASES.push({ name: name + suffix, text: t, nulAt: nul ? at(t, t.indexOf(NUL)) : null });
  }
}
for (const word of WORDS) {
  add(`#${word} then a NUL and a line end`, `${block(word, `${NUL}\n`)}${tail(word)}`, true);
  add(`#${word} then a NUL, a space and more on the line`, `${block(word, `${NUL} ${onTheLine(word)}\n`)}${tail(word)}`, true);
  add(`#${word} then two NULs`, `${block(word, `${NUL}${NUL}\n`)}${tail(word)}`, true);
  add(`#${word} then a NUL at the end of the file`, block(word, NUL), true);
  // What follows the NUL is what the old scanner compared the bytes past the word with: on
  // macOS, `#elseif` then a NUL and `#endif` gave the native and the wasm parser different trees.
  add(`#${word} then a NUL and #endif`, `${block(word, `${NUL}#endif\n`)}${tail(word)}`, true);
  add(`#${word} then a NUL and a word`, `${block(word, `${NUL}elseA\n`)}${tail(word)}`, true);
  // Controls: no NUL.
  add(`#${word} then a line end (control)`, `${block(word, '\n')}${tail(word)}`, false);
  add(`#${word} then a space and more on the line (control)`, `${block(word, ` ${onTheLine(word)}\n`)}${tail(word)}`, false);
  add(`#${word} as the last bytes of the file (control)`, block(word, ''), false);
}
// Controls: a NUL elsewhere, and after operators (whose scan stops at a word's end already).
add('a NUL after code (control)', `let a = 1${NUL}\nlet b = 2\n`, false);
add('a NUL after ==', `let c = a ==${NUL} b\n`, false);
add('a NUL after ->', `func f()${NUL}->${NUL} Int { 1 }\n`, false);
add('a NUL after as', `let d = x as${NUL} Int\n`, false);
add('a NUL after a custom operator', `let e = a <=>${NUL} b\n`, false);
add('a NUL after ... and ..<', `let r = 0...${NUL}\nlet s = 0..<${NUL}\n`, false);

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

/** The kind ids of the anonymous directive tokens, with the length of each token's text. */
function directiveKinds(): Map<number, number> {
  const lang = getParser('swift')!.language;
  const kinds = new Map<number, number>();
  for (let id = 0; id < lang.nodeTypeCount; id++) {
    const name = lang.nodeTypeForId(id);
    if (name && !lang.nodeTypeIsNamed(id) && /^#(if|elseif|else|endif)$/.test(name)) kinds.set(id, name.length);
  }
  return kinds;
}

/**
 * 2: every directive token of `dump` is exactly as long as its word, on one line, and when
 * the text has a NUL right after a directive, one of those tokens ends at the NUL.
 */
function assertDirectivesPinned(label: string, dump: string, kase: Case): void {
  const kinds = directiveKinds();
  expect(kinds.size, 'the grammar names the four directive tokens').toBeGreaterThanOrEqual(4);
  const tokens: { row: number; start: number; end: number; endRow: number; length: number }[] = [];
  for (const line of dump.split('\n').slice(1)) {
    const m = /^\d+ \d+ (\d+) (\d+):(\d+)-(\d+):(\d+) /.exec(line);
    if (!m) continue;
    const length = kinds.get(Number(m[1]));
    if (length === undefined) continue;
    tokens.push({ row: Number(m[2]), start: Number(m[3]), endRow: Number(m[4]), end: Number(m[5]), length });
  }
  if (kase.text.includes('#')) expect(tokens.length, `${label}: the tree holds a directive token`).toBeGreaterThanOrEqual(1);
  for (const t of tokens) {
    expect({ endRow: t.endRow, end: t.end }, `${label}: a directive token ends where its word ends`).toEqual({
      endRow: t.row,
      end: t.start + t.length,
    });
  }
  if (kase.nulAt) {
    const nul = kase.nulAt;
    expect(
      tokens.some((t) => t.row === nul.row && t.end === nul.column),
      `${label}: the directive before the NUL ends at the NUL (${nul.row}:${nul.column})`
    ).toBe(true);
  }
}

type DebugKernel = { debugTree(language: string, content: string, encoding: string, parseBudgetMs?: number): string };

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/** The reference's extraction (the wasm path), whatever the environment routes. */
function viaReference(filePath: string, source: string): ExtractionResult {
  const before = process.env.CODEGRAPH_KERNEL;
  process.env.CODEGRAPH_KERNEL = '0';
  try {
    return extractFromSource(filePath, source, 'swift');
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = before;
  }
}

describe('a NUL character right after a Swift compiler directive', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['swift']);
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

  it('the texts have the shapes they are named for', () => {
    const byName = new Map(CASES.map((c) => [c.name, c.text]));
    expect(byName.get('#endif then a NUL and a line end')).toBe(`#if A\nlet a = 1\n#endif${NUL}\nlet b = 2\n`);
    expect(byName.get('#if then a NUL, a space and more on the line (CRLF)')).toBe(
      `let z = 0\r\n#if${NUL} B\r\nlet a = 2\r\n#endif\r\n`
    );
    expect(byName.get('#else then a NUL at the end of the file')).toBe(`#if A\nlet a = 1\n#else${NUL}`);
    expect(byName.get('#elseif as the last bytes of the file (control)')).toBe('#if A\nlet a = 1\n#elseif');
    for (const word of WORDS) {
      for (const c of CASES.filter((k) => k.name.startsWith(`#${word} then`) && k.nulAt)) {
        expect(c.text, c.name).toContain(`#${word}${NUL}`);
      }
    }
    expect(byName.get('#elseif then a NUL and #endif')).toBe(`#if A\nlet a = 1\n#elseif${NUL}#endif\nlet a = 2\n#endif\n`);
    expect(CASES.filter((c) => c.nulAt)).toHaveLength(48);
  });

  describe('the wasm tree: every directive token ends where its word ends', () => {
    for (const kase of CASES) {
      it(kase.name, () => {
        assertDirectivesPinned(`${kase.name}: wasm`, wasmDump(kase.text), kase);
      });
    }
  });

  describe.skipIf(!kernelBuilt)('the kernel: the wasm tree, pinned, and the reference\'s extraction', () => {
    for (const kase of CASES) {
      it(kase.name, () => {
        const kernel = getKernel() as unknown as DebugKernel;
        expect(kernel, 'a kernel').not.toBeNull();
        const utf16 = kernel.debugTree('swift', kase.text, 'utf16', BUDGET_MS);
        expect(utf16, `${kase.name}: the native UTF-16 tree is the wasm tree`).toBe(wasmDump(kase.text));
        assertDirectivesPinned(`${kase.name}: native UTF-16`, utf16, kase);
        // Every text is ASCII, so the UTF-8 tree's columns (bytes) are UTF-16's.
        assertDirectivesPinned(`${kase.name}: native UTF-8`, kernel.debugTree('swift', kase.text, 'utf8', BUDGET_MS), kase);

        // Swift's policy reads an all-ASCII text natively, error or not.
        process.env.CODEGRAPH_KERNEL_LANGS = 'swift';
        delete process.env.CODEGRAPH_KERNEL;
        const viaKernel = tryKernelExtract('Sources/Directive.swift', kase.text, 'swift');
        expect(viaKernel, `${kase.name}: the kernel reads the text`).not.toBeNull();
        const k = canon(viaKernel!);
        const w = canon(viaReference('Sources/Directive.swift', kase.text));
        expect(k.nodes, `${kase.name}: nodes`).toEqual(w.nodes);
        expect(k.edges, `${kase.name}: edges`).toEqual(w.edges);
        expect(k.refs, `${kase.name}: refs`).toEqual(w.refs);
        expect(k.errors, `${kase.name}: errors`).toEqual(w.errors);
      });
    }
  });
});
