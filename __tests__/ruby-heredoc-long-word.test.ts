/**
 * A Ruby heredoc word of 256 characters or more (docs/grammars/tree-sitter-ruby.md).
 *
 * tree-sitter-ruby 0.23.1's scanner saved each open heredoc's word with its
 * length in one byte. A word of 256 to about 1,019 characters (`out <<"…"`
 * with a long string written right after `<<`, a half-typed `<<'SQL` whose
 * next quote is far away) came back from that state too short, and the
 * scanner's assertion failed: natively the process aborted, and in wasm the
 * parse threw and every Ruby file parsed after it in the same process failed
 * too. The grammar is now carried with upstream's fix (ad907a69), natively
 * and in the wasm.
 *
 * For each text, built from strings (a fixture's lengths would move under a
 * CRLF checkout), LF and CRLF:
 * 1. the reference (wasm) does not throw, and a clean Ruby file extracted
 *    right after it in the same process still gives its symbols;
 * 2. the kernel does not abort: its extraction runs in a child process, which
 *    must exit 0 and print its result, so a regression fails here by name
 *    instead of ending the test runner;
 * 3. the kernel's tree is the wasm tree, and wherever the kernel reads the
 *    text its result equals the reference's in full objects, in emission
 *    order, errors included.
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

const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');
// eslint-disable-next-line no-control-regex
const isAscii = (s: string): boolean => /^[\x00-\x7f]*$/.test(s);

/** `out <<"…"`: an append written without a space reads as a heredoc opener whose word is the string. */
function appendWithoutSpace(word: string): string {
  return (
    'class Buffer\n' +
    '  def write(out)\n' +
    `    out <<"${word}"\n` +
    '    flush(out)\n' +
    '  end\n' +
    '\n' +
    '  def flush(out)\n' +
    '    out.close\n' +
    '  end\n' +
    'end\n'
  );
}

/** Code with no quote in it, at least `n` characters long. */
function codeWithoutQuotes(n: number): string {
  let s = '';
  for (let i = 0; s.length < n; i++) s += `  def method_${i}(a, b)\n    a + b * ${i}\n  end\n`;
  return s;
}

/** A half-typed `SQL = <<'SQL`: the word runs to the next single quote, `distance` characters on (none when null). */
const HALF_TYPED_HEAD = "class Report\n  SQL = <<'";
function halfTypedOpener(distance: number | null): string {
  if (distance === null) return `${HALF_TYPED_HEAD}SQL\n${codeWithoutQuotes(400)}end\n`;
  const word = `SQL\n${codeWithoutQuotes(distance)}`.slice(0, distance);
  return `${HALF_TYPED_HEAD}${word}'\n  NAME = 'report'\n  def run; NAME; end\nend\n`;
}

const TEXTS: Record<string, string> = {};
for (const n of [255, 256, 300]) TEXTS[`out <<"…" with a word of ${n} characters`] = appendWithoutSpace('x'.repeat(n));
// The fix's room test (the word and its 7 bytes of header must fit the 1,024-byte state) moves
// where a long word stops being saved: every length across that edge.
for (let n = 1010; n <= 1030; n++) TEXTS[`out <<"…" with a word of ${n} characters`] = appendWithoutSpace('x'.repeat(n));
for (const n of [5_000, 100_000]) TEXTS[`out <<"…" with a word of ${n} characters`] = appendWithoutSpace('x'.repeat(n));
for (const n of [100, 300, 1_200]) TEXTS[`SQL = <<'SQL with the next quote ${n} characters on`] = halfTypedOpener(n);
TEXTS["SQL = <<'SQL with no quote after it"] = halfTypedOpener(null);
TEXTS['two long openers on one line'] =
  `def f(out)\n  out <<"${'a'.repeat(300)}" <<"${'b'.repeat(400)}"\n  g(out)\nend\n`;
TEXTS['three long openers on one line'] =
  `def f(out)\n  out <<"${'a'.repeat(260)}" <<'${'b'.repeat(270)}' <<\`${'c'.repeat(280)}\`\n  g(out)\nend\n`;
TEXTS['a long opener inside the interpolation of a heredoc body'] =
  `def report(out)\n  text = <<~EOS\n    head #{out <<"${'x'.repeat(300)}"} tail\n  EOS\n  out.puts(text)\nend\n`;
// Controls: unchanged by the fix.
TEXTS['a clean quoted heredoc (control)'] =
  "class Report\n  SQL = <<-'SQL'\n    select 1 from t where a = 'x'\n  SQL\n  def run; SQL; end\nend\n";
TEXTS['a clean squiggly heredoc (control)'] =
  'class Mail\n  def body(name)\n    <<~TEXT\n      Hello #{name}, #{greeting(name)}\n    TEXT\n  end\nend\n';

/** A character outside ASCII in the long word: natively, a tree with an error defers (policy Ascii). */
const WIDE_TEXT = appendWithoutSpace(`é${'x'.repeat(299)}`);

/** The clean file extracted after each text, and what it must give. */
const CLEAN_AFTER = 'class After\n  def ping\n    pong\n  end\nend\n';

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
function viaReference(filePath: string, source: string): ExtractionResult {
  const before = process.env.CODEGRAPH_KERNEL;
  process.env.CODEGRAPH_KERNEL = '0';
  try {
    return extractFromSource(filePath, source, 'ruby');
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = before;
  }
}

function assertReferenceHolds(name: string, source: string): void {
  const result = viaReference('lib/long_word.rb', source);
  const parseErrors = result.errors.filter((e) => /^Parse error/.test(e.message));
  expect(parseErrors, `${name}: the reference's parse does not throw`).toEqual([]);
  // The file node at least: a parse that threw gives none.
  expect(result.nodes.length, `${name}: the reference extracts the text`).toBeGreaterThanOrEqual(1);

  const after = viaReference('lib/after.rb', CLEAN_AFTER);
  expect(after.errors, `${name}: a clean file right after it`).toEqual([]);
  expect(
    after.nodes.map((n) => `${n.kind}:${n.name}`),
    `${name}: a clean file right after it gives its symbols`
  ).toEqual(['file:after.rb', 'class:After', 'method:ping']);
}

describe('a Ruby heredoc word of 256 characters or more', () => {
  let dir: string;
  let childScript: string;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['ruby']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ruby-heredoc-'));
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
        '  const raw = kernel.extractFile("lib/long_word.rb", text, "ruby", Number(budget));',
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
    const file = path.join(dir, 'long_word.rb');
    fs.writeFileSync(file, source, 'utf8');
    const r = spawnSync(process.execPath, [childScript, KERNEL_PATH, file, String(BUDGET_MS)], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { status: r.status, signal: r.signal, line: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  }

  /** 2 and 3: the kernel survives the text, its tree is the wasm tree, and it reads the text as the reference does. */
  function assertKernelHolds(name: string, source: string): 'read' | 'deferred' {
    const child = extractInChild(source);
    expect(
      { status: child.status, signal: child.signal },
      `${name}: the native extraction ends normally (stderr: ${child.stderr.slice(0, 300)})`
    ).toEqual({ status: 0, signal: null });
    expect(child.line, `${name}: the child prints the kernel's result`).toMatch(/^(ok \{"meta":\d+,"nodes":\d+|threw defer: )/);

    // The text is known to be safe for the kernel now: compare in this process.
    const kernel = getKernel() as unknown as DebugKernel;
    expect(kernel, 'a kernel').not.toBeNull();
    expect(kernel.debugTree('ruby', source, 'utf16', BUDGET_MS), `${name}: the native UTF-16 tree is the wasm tree`).toBe(
      wasmDump(source)
    );

    process.env.CODEGRAPH_KERNEL_LANGS = 'ruby';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract('lib/long_word.rb', source, 'ruby');
    const errorTree = kernel.debugTree('ruby', source, 'utf8', BUDGET_MS).startsWith('E');
    if (viaKernel === null) {
      // Ruby's policy: only a tree with an error and a character outside ASCII defers.
      expect(errorTree && !isAscii(source), `${name}: the kernel defers only under Ruby's policy`).toBe(true);
      expect(child.line, `${name}: the child saw the deferral`).toMatch(/^threw defer: parse tree contains errors/);
      return 'deferred';
    }
    expect(child.line, `${name}: the child read the text`).toMatch(/^ok /);
    const k = canon(viaKernel);
    const w = canon(viaReference('lib/long_word.rb', source));
    expect(k.nodes, `${name}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${name}: edges`).toEqual(w.edges);
    expect(k.refs, `${name}: refs`).toEqual(w.refs);
    expect(k.errors, `${name}: errors`).toEqual(w.errors);
    return 'read';
  }

  it('the texts have the shapes they are named for', () => {
    const at = HALF_TYPED_HEAD.length;
    expect(TEXTS['out <<"…" with a word of 300 characters']).toContain(`out <<"${'x'.repeat(300)}"\n`);
    expect(TEXTS["SQL = <<'SQL with the next quote 300 characters on"]!.indexOf("'", at) - at).toBe(300);
    expect(TEXTS["SQL = <<'SQL with the next quote 1200 characters on"]!.indexOf("'", at) - at).toBe(1_200);
    expect(TEXTS["SQL = <<'SQL with no quote after it"]!.slice(at)).not.toMatch(/['"`]/);
    expect(TEXTS['out <<"…" with a word of 100000 characters']!.length).toBeGreaterThan(100_000);
    expect(Object.keys(TEXTS).filter((k) => /word of 10[123]\d characters/.test(k))).toHaveLength(21);
    expect(isAscii(WIDE_TEXT)).toBe(false);
  });

  describe('the reference does not throw, and the next Ruby file still extracts', () => {
    for (const [name, text] of Object.entries(TEXTS)) {
      it(name, () => {
        assertReferenceHolds(name, text);
        assertReferenceHolds(`${name} (CRLF)`, crlf(text));
      });
    }
    it('a long word with a character outside ASCII', () => {
      assertReferenceHolds('wide', WIDE_TEXT);
      assertReferenceHolds('wide (CRLF)', crlf(WIDE_TEXT));
    });
  });

  describe.skipIf(!kernelBuilt)('the kernel does not abort, and reads the text as the reference does', () => {
    for (const [name, text] of Object.entries(TEXTS)) {
      it(name, () => {
        expect(assertKernelHolds(name, text)).toBe('read');
        expect(assertKernelHolds(`${name} (CRLF)`, crlf(text))).toBe('read');
      });
    }
    it('a long word with a character outside ASCII: deferred under Ruby\'s policy, the tree still the wasm tree', () => {
      // The append opens a heredoc that never ends: a tree with an error, outside ASCII.
      expect(assertKernelHolds('wide', WIDE_TEXT)).toBe('deferred');
      expect(assertKernelHolds('wide (CRLF)', crlf(WIDE_TEXT))).toBe('deferred');
    });
  });
});
