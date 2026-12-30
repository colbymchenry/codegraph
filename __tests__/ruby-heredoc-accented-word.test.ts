/**
 * A quoted Ruby heredoc end word must match its full Unicode characters.
 * The old scanner truncated each code point to a char, swallowing methods
 * after valid end words and closing some heredocs at the wrong line.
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

/** Quoted words with a character of U+0080 to U+00FF. */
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
};

// Compare native and WASM trees when a nested heredoc has a Unicode end word.
const NESTED_HEREDOC = {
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

const TRAILING_WHITESPACE: Record<string, string> = {};
for (const word of ['MARK', 'é']) {
  for (const { operator, indent } of [
    { operator: '', indent: '' },
    { operator: '-', indent: '  ' },
    { operator: '~', indent: '\t' },
  ]) {
    const opener = `${operator}'${word}'`;
    for (const { name, suffix } of [{ name: 'space', suffix: ' ' }, { name: 'tab', suffix: '\t' }]) {
      TRAILING_WHITESPACE[`<<${opener} after trailing ${name} on a body line`] = heredoc(
        opener,
        `${word}${suffix}\ndef decoy; end\n${indent}${word}`,
        indent
      );
    }
  }
}

const MATCHES: Record<string, string> = {
  ...LATIN1,
  ...TRAILING_WHITESPACE,
  'resume: Unicode marker after interpolation': heredoc('"é"', '#{1}é\ndef decoy; end\né'),
  'resume: Unicode marker after an escape': heredoc('"é"', '\\té\ndef decoy; end\né'),
  'CR in permitted indentation': heredoc("-'MARK'", '\rMARK'),
  'interpolation-shaped marker after a continuation': heredoc('"#{2}"', '\\\n#{2}'),
  'Unicode marker after control escape consumes newline': heredoc(
    '"é"', '\\c\né\ndef decoy; end\né'
  ),
  'continuation in a partial marker': heredoc(
    '"é\\Z"', 'é\\\né\\Z\ndef decoy; end\né\\Z'
  ),
  'control escape diverging from a partial marker': heredoc(
    '"é\\Q"', 'é\\c\né\\Q\ndef decoy; end\né\\Q'
  ),
  'meta escape diverging from a partial marker': heredoc(
    '"終\\cQ"', '終\\M-\n終\\cQ\ndef decoy; end\n終\\cQ'
  ),
  'nested control escape diverging from a partial marker': heredoc(
    '"😀\\M-\\Q"', '😀\\M-\\C-\n😀\\M-\\Q\ndef decoy; end\n😀\\M-\\Q'
  ),
  'continued text after interpolation before an interpolation-shaped marker': heredoc(
    '"#{β}"', '#{3}a\\\n#{β}\ndef decoy; end\n#{β}'
  ),
  'continued text after a global variable before an interpolation-shaped marker': heredoc(
    '"#{β}"', '#$!x\\\n#{β}\ndef decoy; end\n#{β}'
  ),
  'continued text before an interpolation-shaped marker in a dash heredoc': heredoc(
    '-"#{β}"', 'text\\\n#{β}\ndef decoy; end\n#{β}'
  ),
  'continued text before an interpolation-shaped marker in a squiggly heredoc': heredoc(
    '~"#{β}"', 'text\\c\n#{β}\ndef decoy; end\n#{β}'
  ),
  'continued text on a later line after interpolation': heredoc(
    '"#{β}"', '#{1}\ntext\\\n#{β}\ndef decoy; end\n#{β}'
  ),
  'continued text with an escape immediately before interpolation': heredoc(
    '"#{β}"', '\\t#{2}a\\\n#{β}\ndef decoy; end\n#{β}'
  ),
  'continued text ending in a control escape in a dash heredoc': heredoc(
    '-"#{β}"', '\\c\n#{β}'
  ),
  'continued text followed by a meta escape in a squiggly heredoc': heredoc(
    '~"#{β}"', '\\\n\\M-\n#{β}'
  ),
  'continued text after interpolation followed by a meta escape in a dash heredoc': heredoc(
    '-"#{β}"', '#{8}\n\\\n\\M-\n#{β}'
  ),
  'continued text beginning with a hash on the first line': heredoc(
    '"#{β}"', '#literal\\\n#{β}\ndef decoy; end\n#{β}'
  ).replace('body line\n', ''),
  'continued text beginning with a hash on a later line': heredoc(
    '"#{β}"', '#literal\\\n#{β}'
  ),
  'continued text in a squiggly heredoc with nonzero indentation': heredoc(
    '~"#{β}"', 'text\\\n\\M-\n#{β}\ndef decoy; end\n#{β}', '  '
  ),
  'squiggly heredoc with a leading bare CR before text': heredoc(
    '~"#{3}"', ' \\\n\\c\n#{3}'
  ).replace('body line', '\ra'),
  'squiggly heredoc with a leading bare CR before a Unicode line': heredoc(
    '~"#{δ}"', '  \\\n \\M-\n#{δ}'
  ).replace('body line', '\r雪'),
  'squiggly heredoc with a blank first line': heredoc(
    '~"#{δ}"', '  \\\n\\c\n#{δ}\ndef decoy; end\n#{δ}'
  ).replace('body line', ''),
  'squiggly heredoc with a tab before a bare CR': heredoc(
    '~"#{δ}"', '  \\\n\\c\n#{δ}\ndef decoy; end\n#{δ}'
  ).replace('body line', '\t\ra'),
  'paired backslashes in a partial marker': heredoc('"\\s"', '\\\\\n\\s'),
  'global interpolation introducer after a continuation': heredoc('"#$"', '\\\n#$'),
  'an indented interpolation introducer stays in the continued body': heredoc(
    '~"#{2}"', '\\\n #{2}\ndef decoy; end\n  #{2}'
  ),
  'resume: Unicode marker after an escaped newline': heredoc('"é"', '\\\né\ndef decoy; end\né'),
  'resume: Unicode marker after three backslashes and a newline': heredoc(
    '"é"', '\\'.repeat(3) + '\né\ndef decoy; end\né'
  ),
  'resume: real marker after two backslashes and a newline': heredoc('"é"', 'é').replace('body line', '\\'.repeat(2)),
  'resume: real marker after a literal backslash and a newline': heredoc("'é'", 'é').replace('body line', '\\'),
  'resume: indented ASCII marker after interpolation': heredoc('~"MARK"', '#{1}MARK\ndef decoy; end\n  MARK', '  '),
  'resume: bare CR after a marker': heredoc("'é'", 'é\rmore\ndef decoy; end\né'),
  'resume: bare CR before a marker': heredoc("'é'", 'body\ré\ndef decoy; end\né'),
  "<<'EOS' (an ASCII word)": heredoc("'EOS'", 'EOS'),
  "<<'EOS' after an ASCII repeated marker": heredoc("'EOS'", 'EOSEOS\ndef decoy; end\nEOS'),
  '<<~EOS (an ASCII bare word)': heredoc('~EOS', 'EOS', '      '),
  "<<'Ω' (outside Latin-1)": heredoc("'Ω'", 'Ω'),
  "<<'日本' (outside Latin-1)": heredoc("'日本'", '日本'),
  "<<'A😀Z' (a supplementary character)": heredoc("'A😀Z'", 'A😀Z'),
  '<<"é" with interpolation in its body': heredoc('"é"', 'é').replace('body line', 'body #{f(1)}'),
  "<<'é' after an indented near miss": heredoc("'é'", '  é\ndef decoy; end\né'),
  "<<'éΩ' after prefix and suffix near misses": heredoc("'éΩ'", 'é\néΩextra\néΩéΩ\ndef decoy; end\néΩ'),
  "<<'š' after a near miss with the same low byte": heredoc("'š'", 'a\ndef decoy; end\nš'),
  "<<-'MARK WORD' after a near miss with an internal tab": heredoc(
    "-'MARK WORD'",
    'MARK\tWORD\ndef decoy; end\n  MARK WORD',
    '  '
  ),
  "<<~'é\t終' after a near miss with an internal space": heredoc(
    "~'é\t終'",
    'é 終\ndef decoy; end\n\té\t終',
    '\t'
  ),
  "<<'MARK ' where the space is part of the marker": heredoc("'MARK '", 'MARK\ndef decoy; end\nMARK '),
  '1,014 ASCII bytes': heredoc("'" + 'A'.repeat(1014) + "'", 'A'.repeat(1014)),
  '1,014 mixed UTF-8 bytes': heredoc("'" + 'A'.repeat(1008) + "é😀'", 'A'.repeat(1008) + 'é😀'),
};

const LONG_WORD = '😀'.repeat(254);
MATCHES['oversized Unicode marker with indentation'] = heredoc(
  '~"' + LONG_WORD + '"', LONG_WORD + '\rmore\ndef decoy; end\n  ' + LONG_WORD, '  '
);
MATCHES['oversized Unicode marker with a literal backslash'] = heredoc(
  "'" + LONG_WORD + "'", '\\\n' + LONG_WORD
);

const OVERSIZED: Record<string, string> = {};
for (const { name, word } of [{ name: 'two-byte', word: 'ü'.repeat(508) }, { name: 'four-byte', word: '😀'.repeat(254) }]) {
  OVERSIZED['resume: over-capacity ' + name + ' marker'] = heredoc("'" + word + "'", word)
    .replace('body line', 'def decoy; end')
    .replace('def after\n  helper(1)\nend\n', '');
}

// An exact end has to be verified before exposing anything after it.
OVERSIZED['oversized Unicode marker with only a near miss'] = heredoc("'" + LONG_WORD + "'", LONG_WORD + 'x');
OVERSIZED['oversized Unicode marker beyond the lookahead budget'] = heredoc(
  "'" + LONG_WORD + "'", 'x'.repeat(16 * 1016) + '\n' + LONG_WORD
);
OVERSIZED['oversized Unicode marker after an escaped newline'] = heredoc(
  '"' + LONG_WORD + '"', '\\\n' + LONG_WORD
);
OVERSIZED['oversized Unicode marker in an ambiguous append'] = heredoc(
  '"' + LONG_WORD + '"', LONG_WORD
).replace('x = <<', 'out <<');
OVERSIZED['oversized Unicode marker before a queued body'] = heredoc(
  "'" + LONG_WORD + "', <<'NEXT']", LONG_WORD + '\ndef decoy; end\nNEXT'
).replace('x = <<', 'x = [<<');

const MISSES: Record<string, string> = {
  "<<'é' never closed": heredoc("'é'", null),
  "<<'é' and a line with another letter (è)": heredoc("'é'", 'è'),
  "<<'é' and a line with a combining accent": heredoc("'é'", 'e\u0301'),
  "<<'é' and a line that repeats the marker": heredoc("'é'", 'éé'),
  "<<'š' and a line with the same low byte": heredoc("'š'", 'a'),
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

const EOF_MARKER = heredoc("'é'", 'é').split('\ndef after')[0]!;

function methods(result: ExtractionResult) {
  return result.nodes
    .filter((node) => node.kind === 'method' || node.kind === 'function')
    .map(({ name, startLine, endLine }) => ({ name, startLine, endLine }));
}

describe('quoted Ruby heredoc end words', () => {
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
    for (const [name, text] of Object.entries({ ...LATIN1, ...NESTED_HEREDOC })) {
      expect(/[\u0080-ÿ]/.test(text), `${name}: a Latin-1 letter`).toBe(true);
      expect(/[Ā-￿]/.test(text), `${name}: nothing beyond Latin-1`).toBe(false);
    }
    expect(LATIN1["<<'\u0080' (U+0080, the first)"]).toContain("<<'\u0080'\n");
    expect(LATIN1["<<'ÿ' (U+00FF, the last)"]).toContain("<<'ÿ'\n");
    expect(LATIN1['<<`é`']).toContain('x = <<`é`\nbody line\né\n');
    expect(LATIN1['two openers on a line']).toContain(`x = [<<'é', <<"ü"]\n`);
    expect(NESTED_HEREDOC['an opener inside the interpolation of a heredoc body']).toContain(`#{f(<<'é')}`);
    expect(isAscii(MATCHES["<<'EOS' (an ASCII word)"]!)).toBe(true);
    expect(isAscii(MATCHES['<<~EOS (an ASCII bare word)']!)).toBe(true);
    expect('š'.charCodeAt(0) & 0xff).toBe('a'.charCodeAt(0));
  });

  for (const [name, text] of Object.entries(MATCHES)) {
    const methodStart = text.split('\n').length - 3;
    it(`closes ${name} at the matching line`, () => {
      for (const source of [text, crlf(text)]) {
        expect(wasmDump(source)[0]).toBe('C');
        expect(methods(viaReference(source))).toEqual([
          { name: 'before', startLine: 1, endLine: 3 },
          { name: 'after', startLine: methodStart, endLine: methodStart + 2 },
        ]);
      }
    });
  }

  for (const [name, prefix] of [
    ['repeated', 'ü'.repeat(507)],
    ['varied', Array.from({ length: 1024 }, (_, i) => String.fromCharCode(0x4e00 + (i * 7919) % 0x5000)).join('')],
  ] as const) {
    const word = prefix + 'é';
    const text = heredoc("'" + word + "'", [
      prefix,
      'def truncated; end',
      prefix + 'è',
      'def mismatched; end',
      word + 'x',
      'def extended; end',
      word,
    ].join('\n'));
    for (const [ending, source] of [['LF', text], ['CRLF', crlf(text)]] as const) {
      it(`closes an oversized Unicode marker only at the exact match (${name}, ${ending})`, () => {
        const tree = parseWithinBudget(getParser('ruby')!, source, BUDGET_MS)!;
        try {
          expect(tree.rootNode.hasError).toBe(false);
          const ends = tree.rootNode.descendantsOfType('heredoc_end');
          expect(ends.map((node) => [node.startPosition.row + 1, node.text])).toEqual([[12, word]]);
        } finally {
          tree.delete();
        }
        if (kernelBuilt) expect(assertKernelHolds(name, source)).toBe('read');
        expect(methods(viaReference(source))).toEqual([
          { name: 'before', startLine: 1, endLine: 3 },
          { name: 'after', startLine: 13, endLine: 15 },
        ]);
      });
    }
  }

  it('rechecks an oversized Unicode marker when an edit changes the first matching line', () => {
    const parser = getParser('ruby')!;
    const word = LONG_WORD + 'é';
    const text = heredoc("'" + word + "'", word + '\ndef decoy; end\n' + word);
    const index = text.indexOf('é\ndef decoy');
    const tree = parseWithinBudget(parser, text, BUDGET_MS)!;
    try {
      expect(tree.rootNode.descendantsOfType('heredoc_end').map((node) => node.startPosition.row + 1)).toEqual([6]);
      const column = LONG_WORD.length;
      tree.edit({
        startIndex: index, oldEndIndex: index + 1, newEndIndex: index + 1,
        startPosition: { row: 5, column },
        oldEndPosition: { row: 5, column: column + 1 },
        newEndPosition: { row: 5, column: column + 1 },
      });
      const edited = parser.parse(text.slice(0, index) + 'è' + text.slice(index + 1), tree)!;
      try {
        expect(edited.rootNode.descendantsOfType('heredoc_end').map((node) => node.startPosition.row + 1)).toEqual([8]);
      } finally {
        edited.delete();
      }
    } finally {
      tree.delete();
    }
  });

  for (const [name, text] of Object.entries({ ...MISSES, ...OVERSIZED })) {
    it(`leaves ${name} open`, () => {
      for (const source of [text, crlf(text)]) {
        expect(methods(viaReference(source))).toEqual([{ name: 'before', startLine: 1, endLine: 3 }]);
      }
    });
  }

  for (const word of ['#{read_value(3)}', "#{read_value('雪')}"]) {
    for (const [operator, head, closingLine] of [['~', ' ', 8], ['~', 'x', 6], ['-', ' ', 6]] as const) {
      const text = [
        'def wrapper; doc = <<' + operator + '"' + word + '"',
        head,
        '\\c',
        '  \\',
        '\\M-',
        word,
        'def probe; hidden_value(4); end',
        word,
        'end',
        'def finish; finish_value(5); end',
        '',
      ].join('\n');
      for (const [ending, source] of [['LF', text], ['CRLF', crlf(text)]] as const) {
        it('chained control escapes close <<' + operator + word + ' at line ' + closingLine + ' with ' + ending, () => {
          const tree = parseWithinBudget(getParser('ruby')!, source, BUDGET_MS)!;
          try {
            expect(tree.rootNode.hasError).toBe(false);
            expect(tree.rootNode.descendantsOfType('heredoc_end').map((n) => n.startPosition.row + 1)).toEqual([closingLine]);
          } finally {
            tree.delete();
          }
          const result = viaReference(source);
          const wrapper = { name: 'wrapper', startLine: 1, endLine: 9 };
          const finish = { name: 'finish', startLine: 10, endLine: 10 };
          const probe = { name: 'probe', startLine: 7, endLine: 7 };
          expect(methods(result)).toEqual(closingLine === 8 ? [wrapper, finish] : [wrapper, probe, finish]);
          const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
          expect(calls.map((r) => [r.referenceName, r.line])).toEqual([
            closingLine === 8 ? ['read_value', 6] : ['hidden_value', 7],
            ['finish_value', 10],
          ]);
          if (kernelBuilt) expect(assertKernelHolds(word, source)).toBe('read');
        });
      }
    }
  }

  it('continued text with an empty line before a control escape respects LF and CRLF', () => {
    const text = heredoc('-"#{β}"', '\\\n\n\\C-\n#{β}\ndef middle; end\n#{β}');
    const before = { name: 'before', startLine: 1, endLine: 3 };
    const middle = { name: 'middle', startLine: 10, endLine: 10 };
    const after = { name: 'after', startLine: 12, endLine: 14 };
    expect(methods(viaReference(text))).toEqual([before, middle, after]);
    expect(methods(viaReference(crlf(text)))).toEqual([before, after]);
    if (kernelBuilt) {
      expect(assertKernelHolds('continued LF', text)).toBe('read');
      expect(assertKernelHolds('continued CRLF', crlf(text))).toBe('read');
    }
  });

  it('recognizes a complete marker at EOF', () => {
    for (const source of [EOF_MARKER, crlf(EOF_MARKER)]) {
      const tree = parseWithinBudget(getParser('ruby')!, source, BUDGET_MS)!;
      try {
        expect(tree.rootNode.hasError).toBe(false);
        expect(tree.rootNode.descendantsOfType('heredoc_end').map((node) => node.text)).toEqual(['é']);
      } finally {
        tree.delete();
      }
    }
  });

  describe.skipIf(!kernelBuilt)('the kernel reads the text as the reference does', () => {
    it('recognizes a complete marker at EOF', () => {
      expect(assertKernelHolds('marker at EOF', EOF_MARKER)).toBe('read');
      expect(assertKernelHolds('marker at EOF (CRLF)', crlf(EOF_MARKER))).toBe('read');
    });
    for (const [name, text] of Object.entries({ ...MATCHES, ...MISSES, ...OVERSIZED, ...NESTED_HEREDOC })) {
      it(name, () => {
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
    it("extracts both methods around a quoted <<'é' heredoc in the native kernel", () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'ruby';
      delete process.env.CODEGRAPH_KERNEL;
      const text = LATIN1["<<'é'"]!;
      for (const source of [text, crlf(text)]) {
        const viaKernel = tryKernelExtract(FILE, source, 'ruby');
        expect(viaKernel).not.toBeNull();
        expect(methods(viaKernel!)).toEqual([
          { name: 'before', startLine: 1, endLine: 3 },
          { name: 'after', startLine: 7, endLine: 9 },
        ]);
      }
    });
  });
});
