/**
 * Kernel↔wasm parity for Cython (#1819).
 *
 * Cython rides the Python walker. Its preParse is TypeScript's and is hoisted
 * (Python is not in the kernel's contract list), so the kernel parses the text
 * the hook wrote, and reads a signature from the source as written
 * (`signatureAsWritten`), where the C types the hook blanked still stand, and
 * a declaration's kind (`declarationAsWritten`: struct, union, enum and its
 * members, an anonymous enum's, `ctypedef`, a C function an extern block
 * declares), which the hook writes as a `class`, an assignment or `if 1:`. The
 * results are compared as full objects in emission order, on the fixture as
 * written, with CRLF line ends and with a BOM.
 *
 * The sweep over a real project is scripts/kernel-parity.mjs (it reads .pyx,
 * .pxd and .pxi as Python). Skips when no kernel binary is staged.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, tryKernelExtractRaw, getKernel, decodeExtractBuffers, resetKernelForTests } from '../src/extraction/kernel';
import { EXTRACTORS } from '../src/extraction/languages';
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

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'kernel-parity', 'Torture.pyx'), 'utf8');

function ordered(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel Cython extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['python']);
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

  function assertParity(filePath: string, source: string, minNodes = 30): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'python');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'python');
    delete process.env.CODEGRAPH_KERNEL;

    const k = ordered(viaKernel!);
    const w = ordered(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaKernel!.errors).toEqual(viaWasm.errors);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  it('Torture.pyx as written, with CRLF line ends and with a BOM', () => {
    const result = assertParity('src/Torture.pyx', FIXTURE);
    // Pinned on the kernel arm, so both arms drifting together can't lose it.
    expect(result.nodes.find((n) => n.name === 'shift_value')?.signature).toBe('(int64_t* values, Py_ssize_t n, int64_t k=1)');
    const kinds = (kind: string): string[] => result.nodes.filter((n) => n.kind === kind).map((n) => n.name);
    expect(kinds('struct')).toEqual(['pandas_datetime_struct', 'Moments', 'Packed', 'pair_struct', 'named_t', 'tokenizer_t']);
    expect(kinds('union')).toEqual(['Number', 'raw_t', 'value_t']);
    expect(kinds('enum')).toEqual(['Resolution', 'Inline', 'Flags', 'Visibility', 'ParserState', 'Pair', 'Sides']);
    expect(kinds('enum_member')).toEqual([
      'RESO_NS', 'RESO_US', 'RED', 'GREEN', 'MAX_DEPTH', 'FLAG_A', 'FLAG_B', 'HIDDEN', 'SHOWN',
      'START_RECORD', 'START_FIELD', 'IN_FIELD', 'ERROR_OVERFLOW', 'ERROR_INVALID_CHARS', 'CALLING_READ_FAILED',
      'LEFT', 'RIGHT', 'TOP', 'BOTTOM',
    ]);
    expect(kinds('type_alias')).toEqual(['uint64_alias', 'scale_func', 'pair_t', 'numeric_t', 'index_t', 'name_t', 'vec_t', 'read_callback', 'tm_t', 'tz_t']);
    // A header a backslash joins across lines.
    expect(result.nodes.find((n) => n.name === 'joined')).toMatchObject({ kind: 'function', signature: '(int x)' });
    // A C function an extern block declares, signed as written over its lines.
    expect(result.nodes.find((n) => n.name === 'tokenize_nrows')).toMatchObject({
      kind: 'function',
      signature: 'int tokenize_nrows(\n        tokenizer_t *self, uint64_t nrows\n    ) except -1',
    });
    expect(result.nodes.find((n) => n.name === 'scale_func')?.signature).toBe('ctypedef double (*scale_func)(double value) noexcept nogil');
    assertParity('src/Torture.pyx', FIXTURE.replace(/\n/g, '\r\n'));
    // A BOM before line 1's Cython statement.
    assertParity('src/Torture.pyx', '\uFEFFcimport numpy as cnp\ncdef int first(int x):\n    return x\n' + FIXTURE);
  });

  it('a binary whose contract lists no declarationsAsWritten leaves a Cython file to the wasm extractor', () => {
    const kernel = getKernel()!;
    expect(kernel.contractInfo().declarationsAsWritten).toEqual(['python']);
    const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
    const original = mod.contractInfo;
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    try {
      mod.contractInfo = () => {
        const info = original.call(kernel);
        delete info.declarationsAsWritten;
        return info;
      };
      resetKernelForTests();
      expect(getKernel()).not.toBeNull();
      // A Cython file the hook changes: neither path reads it.
      expect(tryKernelExtract('src/Torture.pyx', FIXTURE, 'python')).toBeNull();
      expect(tryKernelExtractRaw('src/Torture.pyx', FIXTURE, 'python')).toBeNull();
      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource('src/Torture.pyx', FIXTURE, 'python');
      delete process.env.CODEGRAPH_KERNEL;
      expect(ordered(extractFromSource('src/Torture.pyx', FIXTURE, 'python'))).toEqual(ordered(viaWasm));
      // One it leaves alone, and a .py file, are the kernel's as before.
      expect(tryKernelExtract('src/plain.pyx', 'def f(x):\n    return x\n', 'python')).not.toBeNull();
      expect(tryKernelExtract('src/plain.py', 'cdef = 1\n', 'python')).not.toBeNull();
    } finally {
      mod.contractInfo = original;
      resetKernelForTests();
    }
    expect(tryKernelExtract('src/Torture.pyx', FIXTURE, 'python')).not.toBeNull();
  });

  it('a .pxd and a .pxi', () => {
    const pxd =
      'cdef class Holder:\n    cdef readonly long value\n    cpdef long get(self)\n    cdef inline long twice(self):\n        return 2 * self.value\n\n' +
      'cdef inline bint is_leap(long year) noexcept nogil:\n    return year % 4 == 0\n';
    const declared = assertParity('src/np_datetime.pxd', pxd, 2);
    expect(declared.nodes.some((n) => n.name === 'Holder' || n.name === 'twice')).toBe(false);
    expect(declared.nodes.find((n) => n.name === 'is_leap')?.signature).toBe('(long year)');
    assertParity('src/helpers.pxi', FIXTURE);
  });

  it('the kernel reads a declaration\'s kind from the source as written, and only when it is given', () => {
    const pre = EXTRACTORS.python!.preParse!(FIXTURE, 'src/Torture.pyx');
    const kernel = getKernel()!;
    const kindsOf = (buffers: ReturnType<typeof kernel.extractFile>): string[] =>
      decodeExtractBuffers(buffers, 'src/Torture.pyx', 'python').nodes
        .filter((n) => ['Moments', 'Number', 'Resolution', 'uint64_alias', 'make_ordinal', 'ERROR_OVERFLOW'].includes(n.name))
        .map((n) => `${n.kind}:${n.name}`);
    expect(kindsOf(kernel.extractFile('src/Torture.pyx', pre, 'python'))).toEqual([
      'variable:uint64_alias', 'variable:make_ordinal', 'class:Moments', 'class:Resolution', 'class:Number',
    ]);
    expect(kindsOf(kernel.extractFile('src/Torture.pyx', pre, 'python', undefined, FIXTURE))).toEqual([
      'type_alias:uint64_alias', 'function:make_ordinal', 'struct:Moments', 'enum:Resolution', 'union:Number', 'enum_member:ERROR_OVERFLOW',
    ]);
  });

  it('the kernel reads a signature from the source as written, and only when it differs', () => {
    const source = FIXTURE;
    const pre = EXTRACTORS.python!.preParse!(source, 'src/Torture.pyx');
    expect(pre).not.toBe(source);
    const kernel = getKernel()!;
    const sig = (buffers: ReturnType<typeof kernel.extractFile>): string | undefined =>
      decodeExtractBuffers(buffers, 'src/Torture.pyx', 'python').nodes.find((n) => n.name === '_check')?.signature;
    // Without the text as written the kernel reads the blanked one.
    expect(sig(kernel.extractFile('src/Torture.pyx', pre, 'python'))).not.toContain('npy_datetimestruct');
    expect(sig(kernel.extractFile('src/Torture.pyx', pre, 'python', undefined, source))).toBe(
      '(npy_datetimestruct *dts, const int64_t[:, ::1] stamps not None)'
    );
    // A plain Python file: passing the parsed text itself changes nothing.
    const plain = 'def f(a, b=1):\n    return g(a)\n';
    const once = kernel.extractFile('src/plain.py', plain, 'python');
    const same = kernel.extractFile('src/plain.py', plain, 'python', undefined, plain);
    expect(Buffer.compare(once.arena, same.arena)).toBe(0);
    expect(Buffer.compare(once.nodes, same.nodes)).toBe(0);
  });
});
