/**
 * Kernel↔wasm COBOL extraction parity.
 *
 * Asserts the native walker (codegraph-kernel/src/cobol.rs) produces the SAME
 * ExtractionResult as the wasm TreeSitterExtractor — nodes, edges and
 * unresolved refs as full objects, IN EMISSION ORDER (resolution reads refs
 * in row order, so an order change is a graph change) — over the checked-in
 * torture fixtures:
 *
 *  - torture.cbl — FD / WORKING-STORAGE / LINKAGE records (levels 01, 05,
 *    10, 66, 77, 88, FILLER, OCCURS), COPY and EXEC SQL INCLUDE between data
 *    entries (scoped to the open item), EXEC SQL DECLARE, the write refs
 *    (MOVE / ADD / SUBTRACT / COMPUTE, `OF` qualifiers, subscripts, special
 *    registers), PERFORM … THRU, CALL literal vs data name, GO TO, EXEC CICS
 *    LINK / XCTL / RETURN / START with literal and data-item targets, COPY in
 *    the procedure division (from the program, not the paragraph), sections
 *    and paragraphs with their rebuilt extents, non-ASCII strings before a
 *    reference on the same line (UTF-16 columns) and JS-only whitespace inside
 *    a data entry's signature.
 *  - torture-programs.cbl — two programs, a quoted PROGRAM-ID, the FIRST data
 *    item of a name answering derefSameFileValue, TRANSID values that are too
 *    long or hold a `-`, a signature cut at 120 units, GO TO … DEPENDING ON,
 *    DECLARATIVES, statements before the first header.
 *  - torture-data.cpy / torture-proc.cpy — the copybook_fragment entry point:
 *    a record copybook and a procedure copybook (statements before the first
 *    paragraph go to the file).
 *  - torture-free.cob — a free-format program: preParse shifts every line 7
 *    columns right and plants CGWIDE (the scanner's wide mode, lines past
 *    column 72); both arms parse and report positions in that text.
 *
 * CRLF variants are derived in memory so no checkout can normalize them away.
 * COBOL is routed by default (2026-12-02); every case still routes it by name,
 * so each runs the kernel whatever the environment. The full-repo sweep lives in
 * scripts/kernel-parity.mjs; this suite keeps the invariant in `npm test`.
 * Skips when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1 turns that
 * into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages, getParser } from '../src/extraction/grammars';
import { EXTRACTORS } from '../src/extraction/languages';
import {
  getKernel,
  kernelRoutes,
  tryKernelExtract,
  tryKernelExtractRaw,
  resetKernelForTests,
} from '../src/extraction/kernel';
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

const read = (file: string) => fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8').replace(/\r\n/g, '\n');
const crlf = (s: string) => s.replace(/\n/g, '\r\n');

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel COBOL extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['cobol']);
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

  function viaReference(filePath: string, source: string): ExtractionResult {
    process.env.CODEGRAPH_KERNEL = '0';
    const result = extractFromSource(filePath, source, 'cobol');
    delete process.env.CODEGRAPH_KERNEL;
    return result;
  }

  function assertParity(filePath: string, source: string, minNodes = 3): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'cobol';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'cobol');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const viaWasm = viaReference(filePath, source);

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaWasm;
  }

  const FIXTURES: Array<{ file: string; minNodes: number }> = [
    { file: 'torture.cbl', minNodes: 35 },
    { file: 'torture-programs.cbl', minNodes: 17 },
    { file: 'torture-data.cpy', minNodes: 7 },
    { file: 'torture-proc.cpy', minNodes: 5 },
    { file: 'torture-free.cob', minNodes: 6 },
  ];

  for (const { file, minNodes } of FIXTURES) {
    it(`${file}: programs, data, paragraphs, copybooks, EXEC blocks, quirks`, () => {
      assertParity(`fixtures/${file}`, read(file), minNodes);
    });

    it(`${file} CRLF parity`, () => {
      assertParity(`fixtures/${file} (crlf)`, crlf(read(file)), minNodes);
    });
  }

  it('a free-format file is read in its preParsed text on both arms (7 columns right)', () => {
    const source = read('torture-free.cob');
    const pre = EXTRACTORS.cobol!.preParse!(source, 'fixtures/torture-free.cob');
    expect(pre.startsWith('CGWIDE IDENTIFICATION DIVISION.')).toBe(true);
    const result = assertParity('fixtures/torture-free.cob', source, 6);
    const module = result.nodes.find((n) => n.kind === 'module');
    expect(module?.name).toBe('FREEPGM');
    expect(module?.startColumn).toBe(7);
    const para = result.nodes.find((n) => n.name === 'SUB-PARA');
    expect(para?.startColumn).toBe(7);
  });

  // Cheap pins for quirks a future grammar or reference change would move;
  // parity is the assertion, the wasm arm is the behavior oracle.
  const program = (body: string[], data: string[] = []): string =>
    [
      '       IDENTIFICATION DIVISION.',
      '       PROGRAM-ID. MICRO.',
      '       DATA DIVISION.',
      '       WORKING-STORAGE SECTION.',
      ...data,
      '       PROCEDURE DIVISION.',
      ...body,
      '',
    ].join('\n');
  const MICROS: Array<{ name: string; source: string; minNodes: number }> = [
    {
      // terminateSqlIncludes (preParse) writes the period a DB2 single-line
      // include lacks; on a CRLF line it does not (`$` stops at the \r).
      name: 'period-less EXEC SQL INCLUDE between paragraphs',
      source: program([
        '       PARA-1.',
        '           DISPLAY "A".',
        '           EXEC SQL INCLUDE MEMBERX END-EXEC',
        '       PARA-2.',
        '           DISPLAY "B".',
      ]),
      minNodes: 5,
    },
    {
      name: 'EXEC CICS targets through data items: first item of a name, VALUE or none',
      source: program(
        [
          '       MAIN.',
          '           EXEC CICS LINK PROGRAM(WS-P) END-EXEC',
          '           EXEC CICS LINK PROGRAM(ws-p) END-EXEC',
          '           EXEC CICS XCTL PROGRAM(WS-NONE) END-EXEC',
          '           EXEC CICS RETURN TRANSID(WS-T) END-EXEC',
          '           EXEC CICS START TRANSID(WS-LONG) END-EXEC',
          "           EXEC CICS LINK PROGRAM('A1') TRANSID('B2') END-EXEC",
          '           STOP RUN.',
        ],
        [
          "       01  WS-P                PIC X(8) VALUE 'FIRSTP'.",
          '       01  WS-NONE             PIC X(8).',
          "       01  WS-T                PIC X(4) VALUE 't1'.",
          "       01  WS-LONG             PIC X(8) VALUE 'TOOLONG'.",
          "       01  WS-P                PIC X(8) VALUE 'SECONDP'.",
        ]
      ),
      minNodes: 7,
    },
    {
      name: 'a section header without a paragraph, statements before any header',
      source: program([
        '           CALL "BEFORE".',
        '       ONLY-SEC SECTION.',
        '           CALL "INSEC".',
        '       NEXT-SEC SECTION.',
        '       P1.',
        '           PERFORM ONLY-SEC THRU NEXT-SEC.',
      ]),
      minNodes: 5,
    },
  ];

  for (const m of MICROS) {
    it(`micro: ${m.name}`, () => {
      assertParity(`micro/${m.name.replace(/[^a-z0-9]+/gi, '-')}.cbl`, m.source, m.minNodes);
    });
    it(`micro (crlf): ${m.name}`, () => {
      // The CRLF form of the period-less include has a parse error on both
      // arms; the kernel reads that tree too and the result is the reference's.
      const source = crlf(m.source);
      process.env.CODEGRAPH_KERNEL_LANGS = 'cobol';
      const routed = canon(extractFromSource(`micro/${m.name}.cbl`, source, 'cobol'));
      expect(routed).toEqual(canon(viaReference(`micro/${m.name}.cbl`, source)));
    });
  }

  // The external scanner's iswspace / towlower / towupper come from the
  // runtime: web-tree-sitter's (musl) for the wasm, a table taken from it for
  // the native build (grammars/cobol/cg_wctype.h). These characters are
  // where a native C library answers differently (MSVC's C locale counts
  // U+00A0 as a space and lowercases A-Z only; a 16-bit wint_t truncates
  // U+10020 to a space). Each case must reach the same result; the kernel's
  // tree is in error exactly when the wasm grammar's is, and the kernel reads
  // it either way (policy All: a tree with an error is parsed again as UTF-16).
  const SCANNER_CASES: Array<[string, string]> = [
    ['U+00A0 between words', '           MOVE 1 TO WS-A.'],
    ['U+202F after a word', '           MOVE 1 TO WS-A .'],
    ['U+1680 between words', '           MOVE 1 TO WS-A.'],
    ['U+0085 between words', '           MOVE\u00851 TO WS-A.'],
    ['U+3000 between words', '           MOVE　1 TO WS-A.'],
    ['U+10020 between words', '           MOVE\u{10020}1 TO WS-A.'],
    ['U+0164 before ND-EXEC', '           EXEC SQL INCLUDE AAA ŤND-EXEC END-EXEC.'],
    ['U+10045 before ND-EXEC', '           EXEC SQL INCLUDE AAA \u{10045}ND-EXEC END-EXEC.'],
  ];
  for (const [name, line] of SCANNER_CASES) {
    it(`scanner character classes: ${name}`, () => {
      const source = program(['       MAIN.', line, '           STOP RUN.'], ["       01  WS-A                PIC X(8) VALUE 'AB'."]);
      const pre = EXTRACTORS.cobol!.preParse!(source, 'scan.cbl');
      const tree = getParser('cobol')!.parse(pre)!;
      const wasmHasError = tree.rootNode.hasError;
      tree.delete();
      const kernel = getKernel() as unknown as { debugTree(l: string, c: string, e: string, b?: number): string };
      expect(kernel.debugTree('cobol', pre, 'utf8', 10_000)[0], 'the kernel\'s tree is in error exactly when the wasm tree is').toBe(
        wasmHasError ? 'E' : 'C'
      );
      process.env.CODEGRAPH_KERNEL_LANGS = 'cobol';
      const viaKernel = tryKernelExtract(`micro/${name}.cbl`, source, 'cobol');
      expect(viaKernel, 'the kernel reads it, broken or not').not.toBeNull();
      const reference = canon(viaReference(`micro/${name}.cbl`, source));
      expect(canon(viaKernel!)).toEqual(reference);
      process.env.CODEGRAPH_KERNEL_LANGS = 'cobol';
      const routed = canon(extractFromSource(`micro/${name}.cbl`, source, 'cobol'));
      expect(routed).toEqual(reference);
    });
  }

  // A signature is collapsed and cut to 119 UTF-16 units with a bare `.slice`
  // (cobol.ts collapse). Where the cut splits a surrogate pair, JS keeps the
  // lone high surrogate, which the kernel's UTF-8 wire cannot carry; SQLite
  // stores it as U+FFFD. The kernel emits U+FFFD, so the stored rows are
  // byte-identical. Pinned against node:sqlite itself, strings otherwise equal.
  it('a signature cut through a surrogate pair is stored as the reference stores it', () => {
    const source = read('cobol-surrogate-cut.cbl');
    process.env.CODEGRAPH_KERNEL_LANGS = 'cobol';
    const viaKernel = tryKernelExtract('fixtures/cobol-surrogate-cut.cbl', source, 'cobol');
    expect(viaKernel).not.toBeNull();
    const viaWasm = viaReference('fixtures/cobol-surrogate-cut.cbl', source);

    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (s TEXT)');
    const stored = (s: string): string => {
      db.prepare('DELETE FROM t').run();
      db.prepare('INSERT INTO t (s) VALUES (?)').run(s);
      return (db.prepare('SELECT s FROM t').get() as { s: string }).s;
    };
    const asStored = (r: ExtractionResult): ExtractionResult => ({
      ...r,
      nodes: r.nodes.map((n) => (n.signature === undefined ? n : { ...n, signature: stored(n.signature) })),
    });
    const sigs = (r: ExtractionResult): Record<string, string | undefined> =>
      Object.fromEntries(r.nodes.filter((n) => n.kind === 'constant').map((n) => [n.name, n.signature]));
    expect(sigs(viaWasm)['CUT-INSIDE']!.endsWith('Q\ud83d…')).toBe(true);
    expect(sigs(viaKernel!)['CUT-INSIDE']!.endsWith('Q�…')).toBe(true);
    expect(sigs(viaWasm)['CUT-AFTER']!.endsWith('Q\u{1F600}…')).toBe(true);
    expect(sigs(viaKernel!)['CUT-AFTER']).toBe(sigs(viaWasm)['CUT-AFTER']);

    const k = canon(asStored(viaKernel!));
    const w = canon(asStored(viaWasm));
    expect(k.nodes).toEqual(w.nodes);
    expect(k.edges).toEqual(w.edges);
    expect(k.refs).toEqual(w.refs);
    // Storing changes nothing the kernel emitted: it is already as stored.
    expect(canon(viaKernel!)).toEqual(k);
    db.close();
  });

  // The routing decision (2026-12-02): COBOL is routed by default, now that
  // the kernel reads a file with parse errors itself (kernel/index.ts has the
  // numbers). With no variable set the kernel extracts it, a clean file and a
  // broken one alike, and the result is the reference's; CODEGRAPH_KERNEL=0
  // still sends it to the reference, even with CODEGRAPH_KERNEL_LANGS=all;
  // routing it by name is the same as the default.
  it('is routed by default: the default route gives the reference result, broken or not, and CODEGRAPH_KERNEL=0 is the reference', () => {
    const kernel = getKernel();
    expect(kernel).not.toBeNull();
    const calls: string[] = [];
    const extractFile = kernel!.extractFile.bind(kernel);
    kernel!.extractFile = ((filePath: string, content: string, language: string, budget?: number) => {
      calls.push(language);
      return extractFile(filePath, content, language, budget);
    }) as typeof kernel.extractFile;
    // The kernel applies COBOL's preParse itself: the route hands it the text as written there.
    const extractFileAsWritten = kernel!.extractFileAsWritten!.bind(kernel);
    kernel!.extractFileAsWritten = ((filePath: string, content: string, language: string, budget?: number) => {
      calls.push(language);
      return extractFileAsWritten(filePath, content, language, budget);
    }) as typeof kernel.extractFileAsWritten;
    try {
      // A clean file, and one whose tree has an error.
      const broken = program(['       MAIN.', '           MOVE MOVE MOVE.', '           STOP RUN.']);
      for (const [file, source, minNodes] of [
        ['fixtures/torture.cbl', read('torture.cbl'), 35],
        ['src/BROKEN.cbl', broken, 2],
      ] as const) {
        const reference = canon(viaReference(file, source));
        expect(reference.nodes.length, file).toBeGreaterThanOrEqual(minNodes);

        // The kill switch: the reference path, and the kernel is never called ...
        process.env.CODEGRAPH_KERNEL = '0';
        delete process.env.CODEGRAPH_KERNEL_LANGS;
        expect(kernelRoutes('cobol'), file).toBe(false);
        calls.length = 0;
        expect(canon(extractFromSource(file, source, 'cobol')), file).toEqual(reference);
        expect(calls, `${file}: no kernel call with CODEGRAPH_KERNEL=0`).toEqual([]);
        // ... with every language named as well.
        process.env.CODEGRAPH_KERNEL_LANGS = 'all';
        expect(kernelRoutes('cobol'), file).toBe(false);
        expect(canon(extractFromSource(file, source, 'cobol')), file).toEqual(reference);
        expect(calls, `${file}: no kernel call with CODEGRAPH_KERNEL=0 and CODEGRAPH_KERNEL_LANGS=all`).toEqual([]);

        // A clean environment: the kernel extracts it, to the reference's result.
        delete process.env.CODEGRAPH_KERNEL;
        delete process.env.CODEGRAPH_KERNEL_LANGS;
        expect(kernelRoutes('cobol')).toBe(true);
        expect(kernelRoutes('java')).toBe(true);
        calls.length = 0;
        expect(canon(extractFromSource(file, source, 'cobol')), file).toEqual(reference);
        expect(calls, file).toEqual(['cobol']);
        expect(tryKernelExtractRaw(file, source, 'cobol'), file).not.toBeNull();

        // Routed by name: the same.
        process.env.CODEGRAPH_KERNEL_LANGS = 'cobol';
        expect(kernelRoutes('cobol')).toBe(true);
        calls.length = 0;
        expect(canon(extractFromSource(file, source, 'cobol')), file).toEqual(reference);
        expect(calls, file).toEqual(['cobol']);
      }
    } finally {
      kernel!.extractFile = extractFile;
      kernel!.extractFileAsWritten = extractFileAsWritten;
    }
  });

  it('files with parse errors are read by the kernel, as the reference reads them (the UTF-16 tree)', () => {
    const broken = program(['       MAIN.', '           MOVE MOVE MOVE.', '           STOP RUN.']);
    const viaWasm = assertParity('src/BROKEN.cbl', broken, 2);
    expect(viaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
  });
});
