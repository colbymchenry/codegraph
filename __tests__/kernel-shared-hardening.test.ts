/**
 * Three behaviours of the kernel's shared modules, pinned against the
 * TypeScript reference (CODEGRAPH_KERNEL=0) for every language at once:
 *
 * 1. Doc comments are cleaned with JavaScript's whitespace
 *    (codegraph-kernel/src/docstring.rs, textutil.rs `is_js_space`): JS
 *    `trim()` and `\s` strip U+FEFF and keep U+0085, where Rust's strip
 *    U+0085 and keep U+FEFF. A doc comment that begins or ends with either
 *    differed in every kernel language before.
 * 2. A signature cut to a length lands on the same stored bytes when the cut
 *    falls inside a surrogate pair. Every cut the kernel's walkers make today
 *    ports `sliceUnits`, which stops a unit short in both arms; these
 *    fixtures pin that, compared as node:sqlite stores the strings. The
 *    shared `slice_utf16_stored` is for a reference that cuts with a bare
 *    `.slice(0, n)` (its lone half is stored as U+FFFD): the last test pins
 *    that storage rule, the bytes textutil.rs's unit test expects.
 * 3. Nested calls whose names grow with the square of their depth defer on
 *    the per-extraction arena budget (stack.rs) instead of asking for
 *    gigabytes, on the main thread and in a default-sized parse worker.
 *
 * Skips without a staged kernel; CODEGRAPH_KERNEL_EXPECT=1 makes that fail.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult, Language } from '../src/types';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(
  REPO,
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);
const DIST_KERNEL = path.join(REPO, 'dist', 'extraction', 'kernel');
const distBuilt = fs.existsSync(path.join(DIST_KERNEL, 'index.js'));

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/** Full objects, in emission order: order decides row ids downstream. */
function ordered(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

function bothArms(filePath: string, source: string, lang: Language): { kernel: ExtractionResult; reference: ExtractionResult } {
  process.env.CODEGRAPH_KERNEL_LANGS = 'all';
  delete process.env.CODEGRAPH_KERNEL;
  const kernel = tryKernelExtract(filePath, source, lang);
  expect(kernel, `kernel extraction deferred or failed for ${filePath}`).not.toBeNull();
  process.env.CODEGRAPH_KERNEL = '0';
  const reference = extractFromSource(filePath, source, lang);
  delete process.env.CODEGRAPH_KERNEL;
  expect(reference.errors, `${filePath}: the reference parses it`).toEqual([]);
  return { kernel: kernel!, reference };
}

function expectParity(filePath: string, source: string, lang: Language): { kernel: ExtractionResult; reference: ExtractionResult } {
  const arms = bothArms(filePath, source, lang);
  const k = ordered(arms.kernel);
  const w = ordered(arms.reference);
  expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
  expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
  expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
  return arms;
}

/** The bytes node:sqlite stores for each string, as hex. */
function storedHex(values: Array<string | undefined>): string[] {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t (i INTEGER, v TEXT)');
    const insert = db.prepare('INSERT INTO t VALUES (?, ?)');
    values.forEach((v, i) => insert.run(i, v ?? null));
    return (db.prepare('SELECT hex(v) AS h FROM t ORDER BY i').all() as Array<{ h: string }>).map((r) => r.h);
  } finally {
    db.close();
  }
}

// --- 1. doc-comment whitespace ---------------------------------------------------

const CHARS: Record<string, string> = {
  feff: '﻿',
  nel: '\u0085',
  nbsp: ' ',
  ideo: '　',
  ls: ' ',
};
const LINE = (c: string): string[] => [`//${c}doc text${c}`, `/// ${c}doc${c}`, `//${c}${c}a\n//${c}b ${c}`];
const BLOCK = (c: string): string[] => [`/*${c}doc text${c}*/`, `/**${c}\n${c}* doc${c}\n * more ${c}\n${c}*/`, `/**\n * ${c}doc${c}\n */`];
const HASH = (c: string): string[] => [`#${c}doc text${c}`, `# ${c}a\n#${c}b${c}`];
const DASH = (c: string): string[] => [`--${c}doc text${c}`, `--[[${c}doc${c}]]`, `-- ${c}a\n--${c}b${c}`];

/** language, extension, file header, a declaration the comment documents, comment styles. */
const DOC_LANGS: Array<[Language, string, string, string, Record<string, (c: string) => string[]>]> = [
  ['typescript', 'ts', '', 'function f() {}', { line: LINE, block: BLOCK }],
  ['javascript', 'js', '', 'function f() {}', { line: LINE, block: BLOCK }],
  ['java', 'java', '', 'class C {}', { line: LINE, block: BLOCK }],
  ['csharp', 'cs', '', 'class C {}', { line: LINE, block: BLOCK }],
  ['go', 'go', 'package p\n', 'func F() {}', { line: LINE, block: BLOCK }],
  ['rust', 'rs', '', 'fn f() {}', { line: LINE, block: BLOCK }],
  ['kotlin', 'kt', '', 'fun f() {}', { line: LINE, block: BLOCK }],
  ['swift', 'swift', '', 'func f() {}', { line: LINE, block: BLOCK }],
  ['scala', 'scala', '', 'class C', { line: LINE, block: BLOCK }],
  ['dart', 'dart', '', 'void f() {}', { line: LINE, block: BLOCK }],
  ['php', 'php', '<?php\n', 'function f() {}', { line: LINE, block: BLOCK, hash: HASH }],
  ['c', 'c', '', 'int f(void) { return 0; }', { line: LINE, block: BLOCK }],
  ['cpp', 'cpp', '', 'int f() { return 0; }', { line: LINE, block: BLOCK }],
  ['python', 'py', '', 'def f():\n    pass', { hash: HASH }],
  ['ruby', 'rb', '', 'def f\nend', { hash: HASH }],
  ['lua', 'lua', '', 'function f() end', { dash: DASH }],
];

function docSource(header: string, decl: string, comments: string[]): string {
  return header + comments.map((c, i) => `${c}\n${decl.replace(/\b[fFC]\b/, (m) => m + i)}\n`).join('\n');
}

// CODEGRAPH_KERNEL=0 turns the kernel off: these assert what it does.
describe.skipIf(!kernelBuilt || process.env.CODEGRAPH_KERNEL === '0')('kernel shared hardening', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages([...new Set([...DOC_LANGS.map(([l]) => l), 'lua', 'r', 'nix', 'python', 'go'] as Language[])]);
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

  it('doc comments beginning and ending with U+FEFF, U+0085, U+00A0, U+3000 and U+2028 match the reference, LF and CRLF', () => {
    let compared = 0;
    let skipped = 0;
    for (const [lang, ext, header, decl, styles] of DOC_LANGS) {
      for (const [cname, c] of Object.entries(CHARS)) {
        for (const [style, make] of Object.entries(styles)) {
          for (const eol of ['\n', '\r\n']) {
            const source = docSource(header, decl, make(c)).replace(/\n/g, eol);
            const file = `ws-${cname}-${style}-${eol === '\n' ? 'lf' : 'crlf'}.${ext}`;
            // U+2028 ends a JS/TS line comment, and what follows does not
            // parse: both arms then take the same wasm path.
            if (cname === 'ls' && style === 'line' && (lang === 'typescript' || lang === 'javascript')) {
              expect(tryKernelExtract(file, source, lang), `${lang} ${file}: defers`).toBeNull();
              skipped++;
              continue;
            }
            expectParity(file, source, lang);
            compared++;
          }
        }
      }
    }
    expect(compared).toBe(296);
    expect(skipped).toBe(4);
  }, 120_000);

  it('a doc comment keeps U+0085 at its ends and loses U+FEFF, as JavaScript trims', () => {
    const { kernel } = expectParity('ws.ts', '//﻿a﻿\nfunction f() {}\n//\u0085b\u0085\nfunction g() {}\n', 'typescript');
    const doc = (name: string): string | undefined => kernel.nodes.find((n) => n.name === name)?.docstring;
    expect(doc('f')).toBe('a');
    expect(doc('g')).toBe('\u0085b\u0085');
  });

  // --- 2. cuts inside a surrogate pair, as stored ------------------------------------

  /**
   * Each cut site the walkers have, with the cut's length and how to find the
   * cut text in the stored signature. `make(k)` puts `k` filler characters
   * before an emoji, so across the scanned `k` one cut lands inside its pair.
   */
  const CUTS: Array<{
    name: string;
    lang: Language;
    file: string;
    units: number;
    make: (k: number) => string;
    body: (sig: string) => string;
  }> = [
    {
      name: 'init_signature (TypeScript const, sliceUnits 100)',
      lang: 'typescript', file: 'cut.ts', units: 100,
      make: (k) => `export const x = "${'a'.repeat(k)}😀${'b'.repeat(120)}";\n`,
      body: (sig) => sig.replace(/^= /, '').replace(/\.\.\.$/, ''),
    },
    {
      name: 'init_signature (Python assignment)',
      lang: 'python', file: 'cut.py', units: 100,
      make: (k) => `X = "${'a'.repeat(k)}😀${'b'.repeat(120)}"\n`,
      body: (sig) => sig.replace(/^= /, '').replace(/\.\.\.$/, ''),
    },
    {
      name: 'Lua require import (lua.ts sliceUnits 100)',
      lang: 'lua', file: 'cut.lua', units: 100,
      make: (k) => `local m = require("${'a'.repeat(k)}😀${'b'.repeat(120)}")\n`,
      body: (sig) => sig,
    },
    {
      name: 'R library import (r.ts sliceUnits 100)',
      lang: 'r', file: 'cut.R', units: 100,
      make: (k) => `library("${'a'.repeat(k)}😀${'b'.repeat(120)}")\n`,
      body: (sig) => sig,
    },
    {
      name: 'Nix callPackage import (nix.ts sliceUnits 100)',
      lang: 'nix', file: 'cut.nix', units: 100,
      make: (k) => `{ p = callPackage ./pkg.nix { s = "${'a'.repeat(k)}😀${'b'.repeat(120)}"; }; }\n`,
      body: (sig) => sig,
    },
    {
      name: 'TypeScript object data member (tree-sitter.ts pair check, 60)',
      lang: 'typescript', file: 'cut.ts', units: 60,
      make: (k) => `export const o = {\n  /** doc */\n  a: "${'a'.repeat(k)}😀${'b'.repeat(80)}",\n};\n`,
      body: (sig) => sig.replace(/^= /, '').replace(/\.\.\.$/, ''),
    },
    {
      name: 'TypeScript RTK config-only endpoint (sliceUnits 80)',
      lang: 'typescript', file: 'cut.ts', units: 80,
      make: (k) => `export const api = createApi({ endpoints: (build) => ({ ep: build.query({ queryFn: make("${'a'.repeat(k)}😀${'b'.repeat(100)}") }) }) });\n`,
      body: (sig) => sig,
    },
    {
      name: 'TypeScript tuple contract (sliceUnits 120)',
      lang: 'typescript', file: 'cut.ts', units: 120,
      make: (k) => `export type T = [Ev<'name', '${'a'.repeat(k)}😀${'b'.repeat(140)}'>];\n`,
      body: (sig) => sig,
    },
  ];

  for (const cut of CUTS) {
    it(`${cut.name}: a cut inside a surrogate pair is stored as the reference stores it`, () => {
      let landedInPair = 0;
      let signatures = 0;
      for (let k = cut.units - 40; k <= cut.units + 5; k++) {
        const { kernel, reference } = expectParity(cut.file, cut.make(k), cut.lang);
        const ks = kernel.nodes.map((n) => n.signature);
        const rs = reference.nodes.map((n) => n.signature);
        expect(storedHex(ks), `k=${k}`).toEqual(storedHex(rs));
        for (const sig of rs) {
          if (sig === undefined) continue;
          signatures++;
          // The cut stopped a unit short of a pair: only the filler is left.
          if (cut.body(sig).length === cut.units - 1 && !/[\uD800-\uDFFF]/.test(cut.body(sig))) landedInPair++;
        }
      }
      expect(signatures, 'the fixture has signatures').toBeGreaterThan(0);
      expect(landedInPair, 'some cut landed inside the pair').toBeGreaterThan(0);
    });
  }

  it('node:sqlite stores a bare .slice() that splits a pair with U+FFFD (what slice_utf16_stored returns)', () => {
    const s = `${'a'.repeat(99)}😀b`;
    const cases: Array<[string, number, string]> = [
      [s, 100, `${'a'.repeat(99)}�`],
      [s, 101, `${'a'.repeat(99)}😀`],
      [s, 99, 'a'.repeat(99)],
      ['😀😀', 1, '�'],
      ['😀😀', 3, '😀�'],
      ['é😀', 2, 'é�'],
    ];
    expect(storedHex(cases.map(([text, n]) => text.slice(0, n)))).toEqual(storedHex(cases.map(([, , stored]) => stored)));
    expect(storedHex(['\uD83D'])).toEqual(['EFBFBD']);
  });

  // --- 3. the arena budget ---------------------------------------------------------

  /**
   * Nested calls each walker stores one callee name per level for, the level's
   * text in it. A plain chain no longer does: past its first steps it is
   * stored as `(...)` and its last ones (#3797).
   */
  const CHAINS: Array<[Language, string, string]> = [
    ['php', 'chain.php', `<?php\nfunction g() { ${'(new B('.repeat(8_000)}1${'))->b()'.repeat(8_000)}; }\n`],
    ['java', 'Chain.java', `class X { void m() { ${'new B('.repeat(8_000)}1${').b()'.repeat(8_000)}; } }\n`],
    ['ruby', 'chain.rb', `def g\n  ${'(a('.repeat(9_000)}1${')).b'.repeat(9_000)}\nend\n`],
  ];

  it('a plain chain of 9,000 calls, past the arena budget before #3797, is read', () => {
    const kernel = getKernel();
    expect(kernel).not.toBeNull();
    const plain: Array<[Language, string, string]> = [
      ['python', 'plain.py', `def g():\n    return f${'()'.repeat(9_000)}\n`],
      ['lua', 'plain.lua', `function g()\n  return f${'()'.repeat(9_000)}\nend\n`],
      ['java', 'Plain.java', `class X { void m() { a${'.b()'.repeat(9_000)}; } }\n`],
      ['r', 'plain.R', `x <- f${'()'.repeat(9_000)}\n`],
      ['scala', 'plain.scala', `object O { val x = f${'()'.repeat(9_000)} }\n`],
    ];
    for (const [lang, file, source] of plain) {
      let message = 'read';
      try {
        kernel!.extractFile(file, source, lang);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message, lang).toBe('read');
    }
  }, 60_000);

  it('nested calls whose names grow with the square of their depth defer on the arena budget', () => {
    const kernel = getKernel();
    expect(kernel).not.toBeNull();
    for (const [lang, file, source] of CHAINS) {
      let message = 'no error';
      try {
        kernel!.extractFile(file, source, lang);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message, lang).toMatch(/^defer: the walk passed its arena budget/);
    }
  }, 60_000);

  // The reference's own result for such a chain is a partial one, cut where
  // the JS stack ran out, so it depends on the caller's stack depth: what is
  // pinned here is that the routed file takes that path and lands.
  it('a deferred chain takes the reference path and is extracted there', () => {
    const [lang, file, source] = CHAINS[0]!;
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtract(file, source, lang)).toBeNull();
    const routed = extractFromSource(file, source, lang);
    expect(routed.nodes.some((n) => n.kind === 'function' && n.name === 'g')).toBe(true);
  }, 60_000);

  describe.skipIf(!distBuilt)('inside a default-sized (4 MiB) parse worker, through dist/', () => {
    let tmp: string;
    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-arena-'));
    });
    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('defers each chain and still extracts a normal file natively', async () => {
      const script = path.join(tmp, 'worker.cjs');
      fs.writeFileSync(
        script,
        [
          `const { parentPort, workerData } = require('worker_threads');`,
          `const { getKernel } = require(${JSON.stringify(DIST_KERNEL)});`,
          `const out = [];`,
          `for (const [lang, file, source] of workerData) {`,
          `  try { const b = getKernel().extractFile(file, source, lang); out.push('kernel:' + b.arena.length); }`,
          `  catch (e) { out.push(String(e && e.message)); }`,
          `}`,
          `parentPort.postMessage(out);`,
        ].join('\n')
      );
      const inputs = [...CHAINS, ['python', 'ok.py', 'def f(a):\n    return g(a).h()\n']];
      const result = await new Promise<string[]>((resolve, reject) => {
        let got: string[] = [];
        const w = new Worker(script, { workerData: inputs });
        w.on('message', (m: string[]) => { got = m; });
        w.on('error', reject);
        w.on('exit', (code) => (code === 0 ? resolve(got) : reject(new Error(`worker exited ${code}`))));
      });
      for (let i = 0; i < CHAINS.length; i++) {
        expect(result[i], CHAINS[i]![0]).toMatch(/^defer: the walk passed its arena budget/);
      }
      expect(result[CHAINS.length]).toMatch(/^kernel:\d+$/);
    }, 120_000);
  });
});
