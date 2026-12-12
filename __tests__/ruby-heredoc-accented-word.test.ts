/**
 * A Ruby heredoc whose quoted end word has a Latin-1 letter (`<<'é'`), read the
 * same way on every platform (docs/design/kernel-error-trees.md, "Signed
 * characters").
 *
 * tree-sitter-ruby's scanner keeps the heredoc's end word in `char`s and
 * compares each with the lexer's full character. A letter of U+0080 to U+00FF
 * kept in a signed `char` is negative and never equals the lexer's character,
 * so the heredoc never closes and the rest of the file is its body; kept in an
 * unsigned `char` it equals, and the heredoc closes. `char` is signed in the
 * WebAssembly build the reference runs and on macOS, Windows and x86-64 Linux;
 * it is unsigned on Linux ARM64. There, before every C file of the kernel was
 * compiled with `-fsigned-char`, the kernel closed the heredoc where the
 * reference did not: both trees clean, not the same tree, and a different
 * graph (the `def` after the heredoc a method natively, heredoc body in the
 * reference). The tests of the quoted Latin-1 words below failed on Linux ARM64
 * on that build and passed on every other platform; they pass everywhere now.
 * (That such a heredoc never closes is the grammar's own fault, upstream's
 * matter: both engines now agree on it, on every platform.)
 *
 * For each text, built from strings, LF and CRLF:
 * 1. the kernel's extraction runs in a child process, which must exit 0;
 * 2. the native UTF-16 tree is the wasm tree, node for node (not asked of the
 *    bare words, below);
 * 3. the kernel's extraction equals the reference's in full objects, in
 *    emission order, errors included, or the kernel defers under Ruby's policy
 *    (a tree with an error and a character outside ASCII).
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
const FILE = 'lib/accented_word.rb';

const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');
// eslint-disable-next-line no-control-regex
const isAscii = (s: string): boolean => /^[\x00-\x7f]*$/.test(s);

/**
 * `x = <<{opener}`, a body, the end line `{end}` (none when null), then a method after it. At the
 * top level, so that a heredoc that never closes leaves a clean tree (its body runs to the end of
 * the file), which the kernel reads whatever the text holds.
 */
function heredoc(opener: string, end: string | null, indent = ''): string {
  return (
    'def before\n' +
    '  setup(0)\n' +
    'end\n' +
    `x = <<${opener}\n` +
    `${indent}body line\n` +
    (end === null ? '' : `${indent}${end}\n`) +
    'def after\n' +
    '  helper(1)\n' +
    'end\n'
  );
}

/** The quoted words with a letter of U+0080 to U+00FF: the class that differed on Linux ARM64. */
const LATIN1: Record<string, string> = {
  "<<'é'": heredoc("'é'", 'é'),
  '<<"é"': heredoc('"é"', 'é'),
  '<<`é`': heredoc('`é`', 'é'),
  "<<~'é'": heredoc("~'é'", 'é', '      '),
  '<<~"é"': heredoc('~"é"', 'é', '      '),
  "<<-'é'": heredoc("-'é'", 'é', '      '),
  '<<-`é`': heredoc('-`é`', 'é', '      '),
  "<<'\u0080' (U+0080, the first)": heredoc("'\u0080'", '\u0080'),
  "<<'ÿ' (U+00FF, the last)": heredoc("'ÿ'", 'ÿ'),
  '<<"DÉBUT" (ASCII and Latin-1 mixed)': heredoc('"DÉBUT"', 'DÉBUT'),
  "<<~'fin_é1' (ASCII, Latin-1, digit)": heredoc("~'fin_é1'", 'fin_é1', '      '),
  "<<'é' never closed": heredoc("'é'", null),
  "<<'é' and an end line with another letter (è)": heredoc("'é'", 'è'),
  'two openers on a line': [
    'def before',
    '  setup(0)',
    'end',
    "x = [<<'é', <<\"ü\"]",
    'first',
    'é',
    'second',
    'ü',
    'def after',
    '  helper(1)',
    'end',
    '',
  ].join('\n'),
  'an opener inside the interpolation of a string': [
    'def before',
    '  setup(0)',
    'end',
    `t = "head #{f(<<'é')} tail"`,
    'inner',
    'é',
    'def after',
    '  helper(1)',
    'end',
    '',
  ].join('\n'),
  'an opener inside the interpolation of a heredoc body': [
    'def before',
    '  setup(0)',
    'end',
    't = <<~EOS',
    "  head #{f(<<'é')} tail",
    '  inner',
    'é',
    '  rest',
    'EOS',
    'def after',
    '  helper(1)',
    'end',
    '',
  ].join('\n'),
};

/** Controls: the same on every platform before the change and after it. */
const CONTROLS: Record<string, string> = {
  "<<'EOS' (an ASCII word)": heredoc("'EOS'", 'EOS'),
  '<<~EOS (an ASCII bare word)': heredoc('~EOS', 'EOS', '      '),
  "<<'Ω' (outside Latin-1: its truncated char matches on no platform)": heredoc("'Ω'", 'Ω'),
  "<<'日本' (outside Latin-1)": heredoc("'日本'", '日本'),
  // U+0161 kept in a char is 0x61, 'a', on every platform: an end line `a` closes it in both engines.
  "<<'š' and an end line `a` (outside Latin-1, its low byte ASCII)": heredoc("'š'", 'a'),
};

/**
 * Bare words with a Latin-1 letter: whether `É` belongs to the word is asked of the C library
 * (`iswalnum`), which answers differently natively and in the wasm runtime, so the native tree
 * has an error where the wasm tree has none on some platforms. Ruby's policy defers such a tree
 * (an error and a character outside ASCII); where the native tree has no error it must be the
 * reference's reading. Either holds on every platform; which one depends on the C library.
 */
const BARE: Record<string, string> = {
  '<<É': heredoc('É', 'É'),
  '<<~FINÉ': heredoc('~FINÉ', 'FINÉ', '      '),
};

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
  const parser = getParser('ruby');
  if (!parser) throw new Error('no wasm parser for ruby');
  const tree = parseWithinBudget(parser, text, BUDGET_MS);
  if (!tree) throw new Error('the wasm parse of a ruby text timed out');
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
    return extractFromSource(FILE, source, 'ruby');
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = before;
  }
}

const methodNames = (r: ExtractionResult): string[] => r.nodes.filter((n) => n.kind === 'method' || n.kind === 'function').map((n) => n.name);

describe('a Ruby heredoc word with a Latin-1 letter', () => {
  let dir: string;
  let childScript: string;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['ruby']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ruby-accent-'));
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
        `  const raw = kernel.extractFile(${JSON.stringify(FILE)}, text, "ruby", Number(budget));`,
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
    const file = path.join(dir, 'accented_word.rb');
    fs.writeFileSync(file, source, 'utf8');
    const r = spawnSync(process.execPath, [childScript, KERNEL_PATH, file, String(BUDGET_MS)], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { status: r.status, signal: r.signal, line: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  }

  /** 1 to 3 for one text. `bare`: a bare word, whose tree is not compared (see BARE). */
  function assertKernelHolds(name: string, source: string, bare = false): 'read' | 'deferred' {
    const child = extractInChild(source);
    expect(
      { status: child.status, signal: child.signal },
      `${name}: the native extraction ends normally (stderr: ${child.stderr.slice(0, 300)})`
    ).toEqual({ status: 0, signal: null });
    expect(child.line, `${name}: the child prints the kernel's result`).toMatch(/^(ok \{"meta":\d+,"nodes":\d+|threw defer: )/);

    const kernel = getKernel() as unknown as DebugKernel;
    expect(kernel, 'a kernel').not.toBeNull();
    const errorTree = kernel.debugTree('ruby', source, 'utf8', BUDGET_MS).startsWith('E');
    if (!bare) {
      expect(kernel.debugTree('ruby', source, 'utf16', BUDGET_MS), `${name}: the native UTF-16 tree is the wasm tree`).toBe(
        wasmDump(source)
      );
    }

    process.env.CODEGRAPH_KERNEL_LANGS = 'ruby';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(FILE, source, 'ruby');
    if (viaKernel === null) {
      expect(errorTree && !isAscii(source), `${name}: the kernel defers only under Ruby's policy`).toBe(true);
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
    for (const [name, text] of Object.entries(LATIN1)) {
      expect(/[\u0080-ÿ]/.test(text), `${name}: a Latin-1 letter`).toBe(true);
      expect(/[Ā-￿]/.test(text), `${name}: nothing beyond Latin-1`).toBe(false);
    }
    expect(LATIN1["<<'\u0080' (U+0080, the first)"]).toContain("<<'\u0080'\n");
    expect(LATIN1["<<'ÿ' (U+00FF, the last)"]).toContain("<<'ÿ'\n");
    expect(LATIN1['<<`é`']).toContain('x = <<`é`\nbody line\né\n');
    expect(LATIN1['two openers on a line']).toContain(`x = [<<'é', <<"ü"]\n`);
    expect(LATIN1['an opener inside the interpolation of a heredoc body']).toContain(`#{f(<<'é')}`);
    for (const text of Object.values(CONTROLS).slice(0, 2)) expect(isAscii(text)).toBe(true);
    expect('š'.charCodeAt(0) & 0xff).toBe('a'.charCodeAt(0));
  });

  it('the reference never closes a quoted heredoc whose word has a letter outside ASCII (the grammar\'s own reading)', () => {
    // The method after the heredoc is heredoc body: only `before` is a method. An ASCII word closes.
    expect(methodNames(viaReference(LATIN1["<<'é'"]!))).toEqual(['before']);
    expect(methodNames(viaReference(LATIN1["<<'ÿ' (U+00FF, the last)"]!))).toEqual(['before']);
    expect(methodNames(viaReference(CONTROLS["<<'EOS' (an ASCII word)"]!))).toEqual(['before', 'after']);
  });

  describe.skipIf(!kernelBuilt)('the kernel reads the text as the reference does', () => {
    for (const [name, text] of Object.entries(LATIN1)) {
      it(name, () => {
        expect(assertKernelHolds(name, text)).toBe('read');
        expect(assertKernelHolds(`${name} (CRLF)`, crlf(text))).toBe('read');
      });
    }
    for (const [name, text] of Object.entries(CONTROLS)) {
      it(`control: ${name}`, () => {
        expect(assertKernelHolds(name, text)).toBe('read');
        expect(assertKernelHolds(`${name} (CRLF)`, crlf(text))).toBe('read');
      });
    }
    for (const [name, text] of Object.entries(BARE)) {
      it(`bare word: ${name} (deferred, or read as the reference does)`, () => {
        expect(['read', 'deferred']).toContain(assertKernelHolds(name, text, true));
        expect(['read', 'deferred']).toContain(assertKernelHolds(`${name} (CRLF)`, crlf(text), true));
      });
    }
    it("the kernel, like the reference, reads the method after `<<'é'` as heredoc body", () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'ruby';
      delete process.env.CODEGRAPH_KERNEL;
      const viaKernel = tryKernelExtract(FILE, LATIN1["<<'é'"]!, 'ruby');
      expect(viaKernel).not.toBeNull();
      expect(methodNames(viaKernel!)).toEqual(['before']);
    });
  });
});
