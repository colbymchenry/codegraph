/**
 * DB2 code writes `EXEC SQL INCLUDE member END-EXEC` with no period, between
 * paragraphs like a COPY; the period the grammar needs is written in before
 * the parse. In a file with CRLF line endings the line ends in `\r`, which was
 * taken for something after `END-EXEC`: no period was written, and the
 * paragraphs and calls below the include were lost.
 *
 * Each text is read with LF and with CRLF, made here in memory (a checkout can
 * normalize the line endings of a file on disk), as shipped and with the native
 * kernel off, and must give the same symbols, edges and references.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, resetKernelForTests } from '../src/extraction/kernel';
import { cobolExtractor } from '../src/extraction/languages/cobol';

const KERNEL_BUILT = fs.existsSync(
  path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
const FIXTURES = path.join(__dirname, 'fixtures', 'kernel-parity');
const text = (...lines: string[]): string => [...lines, ''].join('\n');
const toLf = (source: string): string => source.replace(/\r\n/g, '\n');
const toCrlf = (source: string): string => toLf(source).replace(/\n/g, '\r\n');

const program = (...procedure: string[]): string[] => [
  'IDENTIFICATION DIVISION.',
  'PROGRAM-ID. PAYROLL.',
  'DATA DIVISION.',
  'WORKING-STORAGE SECTION.',
  '    EXEC SQL INCLUDE SQLCA END-EXEC',
  '01  WS-TOTAL PIC 9(4).',
  'PROCEDURE DIVISION.',
  'MAIN-PARA.',
  '    PERFORM LOAD-PARA.',
  ...procedure,
  'LOAD-PARA.',
  '    PERFORM CLOSE-PARA.',
  'CLOSE-PARA.',
  '    STOP RUN.',
];
const fixed = (lines: string[]): string => text(...lines.map((l) => `       ${l}`));

const TEXTS: Record<string, { file: string; source: string }> = {
  'an include between paragraphs': { file: 'src/pay.cbl', source: fixed(program('    EXEC SQL INCLUDE PROCS END-EXEC')) },
  'two of them, and one in lower case': {
    file: 'src/pay.cbl',
    source: fixed(program('    EXEC SQL INCLUDE PROCS END-EXEC', '    EXEC SQL INCLUDE MORE END-EXEC', '    exec sql include last end-exec')),
  },
  'a free-format file': { file: 'src/pay.cob', source: text(...program('  EXEC SQL INCLUDE PROCS END-EXEC')) },
  'one that has its period, and one with a space after it': {
    file: 'src/pay.cbl',
    source: fixed(program('    EXEC SQL INCLUDE PROCS END-EXEC.', '    EXEC SQL INCLUDE MORE END-EXEC ')),
  },
};

function read(file: string, source: string): string[] {
  const result = extractFromSource(file, source, 'cobol');
  const symbols = new Map(result.nodes.map((n) => [n.id, `${n.kind} ${n.qualifiedName} ${n.startLine}-${n.endLine}`]));
  const at = (id: string): string => symbols.get(id) ?? id;
  return [
    ...symbols.values(),
    ...result.edges.map((e) => `${e.kind}: ${at(e.source)} -> ${at(e.target)} at ${e.line}`),
    ...result.unresolvedReferences.map((r) => `${r.referenceKind}: ${at(r.fromNodeId)} -> ${r.referenceName} at ${r.line}:${r.column}`),
  ].map((l) => l.replace(/\r\n/g, '\n')).sort();
}

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cobol']);
});

describe('COBOL SQL INCLUDE before parsing', () => {
  const file = 'src/pay.cbl';
  // Fix the format before the test line so its indentation reaches the rewrite unchanged.
  const source = (line: string) => text('       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAYROLL.', line);

  it.each([
    ['indent before six digits', ' \t000100 EXEC SQL INCLUDE A END-EXEC', ' \t000100 EXEC SQL INCLUDE A END-EXEC.'],
    ['no blank after six digits', '000100EXEC SQL INCLUDE A END-EXEC', '000100EXEC SQL INCLUDE A END-EXEC'],
    ['five digits', '00010 EXEC SQL INCLUDE A END-EXEC', '00010 EXEC SQL INCLUDE A END-EXEC'],
    ['seven digits', '0001000 EXEC SQL INCLUDE A END-EXEC', '0001000 EXEC SQL INCLUDE A END-EXEC'],
    ['no leading blank', 'EXEC SQL INCLUDE A END-EXEC', 'EXEC SQL INCLUDE A END-EXEC'],
    ['CRLF', ' EXEC SQL INCLUDE A END-EXEC\r', ' EXEC SQL INCLUDE A END-EXEC.\r'],
    ['two blanks before text', ' EXEC SQL INCLUDE A END-EXEC  X', ' EXEC SQL INCLUDE A END-EXEC. X'],
    ['mixed indentation', '\t \t EXEC SQL INCLUDE A END-EXEC', '\t \t EXEC SQL INCLUDE A END-EXEC.'],
    ['tabs after the number and before text', '000100\tEXEC SQL INCLUDE A END-EXEC\t X', '000100\tEXEC SQL INCLUDE A END-EXEC. X'],
    ['lower case', ' exec sql include a end-exec', ' exec sql include a end-exec.'],
  ])('%s', (_name, line, expected) => {
    const input = source(line);
    expect(cobolExtractor.preParse!(input, file), 'TypeScript').toBe(source(expected));
    if (KERNEL_BUILT) {
      expect(getKernel()!.debugPreParse!('cobol', file, input) ?? input, 'kernel').toBe(source(expected));
    }
  });

  it.each([
    ['tabs', '\t'.repeat(50_000)],
    ['alternating spaces and tabs', ' \t'.repeat(25_000)],
  ])('leaves COMMIT after 50,000 %s unchanged in under a second', (_name, indent) => {
    const input = source(indent + 'EXEC SQL COMMIT END-EXEC');
    const started = performance.now();
    const rewritten = cobolExtractor.preParse!(input, file);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(rewritten).toBe(input);
  });
});

describe.each([
  [KERNEL_BUILT ? 'as shipped' : 'as shipped, but no native kernel is built here', undefined],
  ['with the native kernel off', '0'],
])('COBOL with CRLF line endings, %s', (_label, kernel) => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CODEGRAPH_KERNEL;
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
    resetKernelForTests();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = saved;
    resetKernelForTests();
  });

  it.each(Object.keys(TEXTS))('%s: CRLF reads as LF does', (name) => {
    const { file, source } = TEXTS[name]!;
    const found = extractFromSource(file, toCrlf(source), 'cobol');
    expect(found.nodes.filter((n) => n.kind === 'function').map((n) => n.name)).toEqual(['MAIN-PARA', 'LOAD-PARA', 'CLOSE-PARA']);
    expect(found.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName)).toEqual(['LOAD-PARA', 'CLOSE-PARA']);
    expect(read(file, toCrlf(source))).toEqual(read(file, toLf(source)));
  });

  it('every whole COBOL fixture reads the same with either line ending', () => {
    const files = fs.readdirSync(FIXTURES).filter((f) => /\.(?:cbl|cob|cpy)$/.test(f) && !f.startsWith('broken-'));
    expect(files.length).toBeGreaterThan(6);
    for (const f of files) {
      const source = fs.readFileSync(path.join(FIXTURES, f), 'utf8');
      expect(read(f, toCrlf(source)), f).toEqual(read(f, toLf(source)));
    }
  });
});
