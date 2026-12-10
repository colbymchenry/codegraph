/**
 * Cython (#1819): `.pyx`, `.pxd` and `.pxi` files are indexed as Python, after
 * a preParse (src/extraction/languages/cython-preparse.ts) rewrites what the
 * Python grammar cannot read into Python of the same length.
 *
 * The fixture (kernel-parity/Torture.pyx) holds every construct the rewrite
 * knows; the cases below pin what each one yields, that the rewrite keeps the
 * file's length and line breaks, and how a project's imports and cimports
 * resolve across `.py`, `.pyx` and `.pxd` files.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, isSourceFile, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { EXTRACTORS } from '../src/extraction/languages';
import { cythonDeclarationAt, preParseCython } from '../src/extraction/languages/cython-preparse';
import type { ExtractionResult } from '../src/types';
import { pythonReopenScope } from '../src/resolution/import-resolver';

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'kernel-parity', 'Torture.pyx'), 'utf8');

const preParse = (source: string, file: string): string => EXTRACTORS.python!.preParse!(source, file);

/** Each line's breaks, so a rewrite that moved one shows. */
const breaks = (s: string): number[] => [...s.matchAll(/\r|\n/g)].map((m) => m.index!);

describe('Cython: detection', () => {
  it('reads .pyx, .pxd and .pxi as Python', () => {
    expect(detectLanguage('pandas/_libs/tslibs/offsets.pyx')).toBe('python');
    expect(detectLanguage('pandas/_libs/tslibs/np_datetime.pxd')).toBe('python');
    expect(detectLanguage('pandas/_libs/khash_for_primitive_helper.pxi')).toBe('python');
    expect(isSourceFile('pkg/module.pyx')).toBe(true);
    expect(isSourceFile('pkg/module.pxd')).toBe(true);
    expect(isSourceFile('pkg/module.pxi')).toBe(true);
    // A Tempita template is not Cython until it is rendered.
    expect(isSourceFile('pkg/module.pyx.in')).toBe(false);
  });
});

describe('Cython: the preParse', () => {
  it('keeps the length and every line break, and leaves a .py file alone', () => {
    const pre = preParse(FIXTURE, 'src/Torture.pyx');
    expect(pre).not.toBe(FIXTURE);
    expect(pre.length).toBe(FIXTURE.length);
    expect(breaks(pre)).toEqual(breaks(FIXTURE));
    const crlf = FIXTURE.replace(/\n/g, '\r\n');
    const preCrlf = preParse(crlf, 'src/Torture.pyx');
    expect(preCrlf.length).toBe(crlf.length);
    expect(breaks(preCrlf)).toEqual(breaks(crlf));
    // The same text in a .py file is not Cython.
    expect(preParse(FIXTURE, 'src/torture.py')).toBe(FIXTURE);
    // Nothing to rewrite: the very same string comes back.
    const plain = 'def f(x):\n    return x\n';
    expect(preParse(plain, 'src/plain.pyx')).toBe(plain);
  });

  it('rewrites each construct to Python of the same length', () => {
    const line = (s: string, file = 'm.pyx'): string => {
      const out = preParseCython(s, file.endsWith('.pxd'));
      expect(out.length, s).toBe(s.length);
      return out;
    };
    expect(line('cimport numpy as cnp')).toBe('import  numpy as cnp');
    expect(line('from .np_datetime cimport npy_datetimestruct')).toBe('from .np_datetime import  npy_datetimestruct');
    expect(line('cdef inline int64_t f(int64_t* a, const double[:, ::1] b not None) noexcept nogil:\n    pass\n')).toBe(
      'def                 f(         a,                      b         )               :\n    pass\n'
    );
    expect(line('cdef int64_t g(int64_t x)\n')).toBe('pass                     \n');
    expect(line('cdef class A(B):\n    cdef readonly int64_t n\n')).toBe('class      A(B):\n    n                      \n');
    expect(line('x = <double*>p + &y\n')).toBe('x =          p +  y\n');
    expect(line('n = sizeof(char *)\n')).toBe('n = sizeof(char  )\n');
    expect(line('v = 0x736f6d6570736575ULL\n')).toBe('v = 0x736f6d6570736575   \n');
    expect(line('n = sizeof(unsigned long long) * k\n')).toBe('n = sizeof(              long) * k\n');
    // A name a backslash put on the next line stays there.
    expect(line('    cdef int32_t[::1] \\\n        weights = f()\n')).toBe('                      \\\n        weights = f()\n');
    expect(line("s = f'{<object>x}'\n")).toBe("s = f'{        x}'\n");
    expect(line('for i from 0 <= i < n by 2:\n    pass\n')).toBe('while      0 <= i < n     :\n    pass\n');
    expect(line('DEF SIZE = 4\nIF SIZE > 2:\n    pass\nELSE:\n    pass\n')).toBe('SIZE     = 4\nif SIZE > 2:\n    pass\nelse:\n    pass\n');
    expect(line('ctypedef fused real:\n    float\n    double\n')).toBe('real = ...          \n         \n          \n');
    // An extern block: its header opens a block, a prototype is `name = ...`
    // (or `name=...` where the line has room for no more), a variable a
    // declaration, a struct returned by a prototype no struct of its own.
    expect(line('cdef extern from "x.h":\n    int f(int)\n')).toBe('if 1                  :\n    f = ...   \n');
    expect(line('cdef extern from *:\n    struct tm* to_tm(int s)\n    int64_t X, Y\n')).toBe(
      'if 1              :\n    to_tm = ...            \n    X        ; Y\n'
    );
    expect(line('cdef extern from "t.h" nogil:\n    int tokenize_nrows(\n        int a)\n')).toBe(
      'if 1                        :\n    tokenize_nrows=... \n              \n'
    );
    // An anonymous enum on one line keeps its members, one statement each.
    expect(line('cdef enum: A, B\n')).toBe('if 1     : A; B\n');
    // A struct nested in a `cdef:` block's anonymous enum and struct.
    expect(line('cdef:\n    enum:\n        LIMIT = 8\n    int64_t n = 0\n')).toBe('if 1:\n    if 1:\n        LIMIT = 8\n    n         = 0\n');
    // A .pxd's class body declares; its `cdef class` is the .pyx's to index.
    expect(line('cdef class A:\n    cpdef int f(self)\n', 'm.pxd')).toBe('if 1:        \n    pass             \n');
  });

  it('the declaration as written at an offset (the cases of python.rs `cython_declarations_as_written`)', () => {
    const kind = (s: string) => cythonDeclarationAt(s, 0)?.kind;
    expect(kind('cdef struct S:')).toBe('struct');
    expect(kind('cdef packed struct S:')).toBe('struct');
    expect(kind('packed struct S:')).toBe('struct');
    expect(kind('cdef public union U:')).toBe('union');
    expect(kind('cpdef enum E:')).toBe('enum');
    expect(kind('ctypedef enum E:')).toBe('enum');
    expect(kind('cdef class C:')).toBeUndefined();
    expect(kind('class C:')).toBeUndefined();
    expect(kind('cdef struct_t x = 1')).toBeUndefined();
    expect(kind('x = 1')).toBeUndefined();
    expect(cythonDeclarationAt('ctypedef fused real:\n    float\n', 0)).toEqual({ kind: 'type_alias', signature: 'ctypedef fused real:' });
    expect(cythonDeclarationAt('ctypedef long n_t "x#y"  # note\r\nz', 0)).toEqual({ kind: 'type_alias', signature: 'ctypedef long n_t "x#y"' });
    expect(cythonDeclarationAt('    cdef enum E:', 4)?.kind).toBe('enum');
  });

  it('Python stays Python: a keyword is never a C type, and a backslash before a line break is kept', () => {
    // `lambda *` is no pointer, `x for x in xs` no C type of several words.
    for (const src of ['f = lambda *, k=0: k\n', 'n = sizeof(x for x in xs)\n', 'n = sizeof(not_a_type if x else y)\n']) {
      expect(preParse(src, 'm.pyx')).toBe(src);
    }
    // A header a backslash joins across lines keeps the join, so its `:` is still the header's.
    expect(preParse('cdef int f(int x) \\\n        nogil:\n    return helper(x)\n', 'm.pyx')).toBe(
      'def      f(    x) \\\n             :\n    return helper(x)\n'
    );
    // A .pxd's class header over several lines: `if 1:` on its first.
    expect(preParse('cdef class A(\\\n    Base):\n    cdef int x\n', 'm.pxd')).toBe('if 1:        \\\n          \n    x         \n');
    expect(preParse('cdef class A(\n        Base):\n    cdef int x\n', 'm.pxd')).toBe('if 1:        \n              \n    x         \n');
  });

  it("a .pxd class's method with a body is the .pyx's, as a prototype is", () => {
    expect(preParse('cdef class A:\n    cdef int x\n    cdef inline int get(self):\n        return self.x\n', 'm.pxd')).toBe(
      'if 1:        \n    x         \n    ' + 'pass'.padEnd(26) + '\n' + ' '.repeat(21) + '\n'
    );
  });

  it('an enum body\'s commas are statements; `ctypedef struct tm tm_t` is an alias; a leading BOM is blank', () => {
    expect(preParse('cdef enum E:\n    A = 1, B = 2\n', 'm.pyx')).toBe('class     E:\n    A = 1; B = 2\n');
    expect(preParse('cdef enum E: A = 1, B = 2\n', 'm.pyx')).toBe('class     E: A = 1; B = 2\n');
    expect(preParse('ctypedef struct tm tm_t\n', 'm.pyx')).toBe('tm_t = ...'.padEnd(23) + '\n');
    expect(preParse('cdef extern from "t.h":\n    ctypedef union u u_t\n', 'm.pyx')).toBe(
      'if 1                  :\n    ' + 'u_t = ...'.padEnd(20) + '\n'
    );
    expect(preParse('\uFEFFcdef int f(int x):\n    return x\n', 'm.pyx')).toBe('\uFEFFdef      f(    x):\n    return x\n');
    expect(preParse('\uFEFFcimport numpy as cnp\n', 'm.pyx')).toBe('\uFEFFimport  numpy as cnp\n');
  });

  it('every pandas-shaped construct in the fixture parses without an error', async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['python']);
    const result = extractFromSource('src/Torture.pyx', FIXTURE);
    expect(result.errors).toEqual([]);
  });
});

describe('Cython: what a file yields', () => {
  let result: ExtractionResult;
  const saved = process.env.CODEGRAPH_KERNEL;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['python']);
    // The wasm extractor; kernel-cython-parity.test.ts holds the kernel to it.
    process.env.CODEGRAPH_KERNEL = '0';
    result = extractFromSource('src/Torture.pyx', FIXTURE);
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = saved;
  });

  const node = (kind: string, qualifiedName: string) =>
    result.nodes.find((n) => n.kind === kind && n.qualifiedName === qualifiedName);
  const refs = (kind: string): string[] =>
    result.unresolvedReferences.filter((r) => r.referenceKind === kind).map((r) => r.referenceName);

  it('functions of every header, with their C types in the signature', () => {
    expect(node('function', 'shift_value')).toMatchObject({
      language: 'python',
      startLine: 79,
      signature: '(int64_t* values, Py_ssize_t n, int64_t k=1)',
    });
    expect(node('function', 'scale')?.signature).toBe('(double value, scale_func fn=NULL)');
    expect(node('function', '_check')?.signature).toBe('(npy_datetimestruct *dts, const int64_t[:, ::1] stamps not None)');
    expect(node('function', '_cleanup')?.signature).toBe('(char **buffers, Py_ssize_t n)');
    expect(node('function', 'roll_values')?.signature).toBe(
      '(ndarray[int64_t, ndim=1] values not None, object tz=None, *, bint strict=False)'
    );
    // A prototype declares what is defined elsewhere: no node.
    expect(result.nodes.some((n) => n.name === '_forward')).toBe(false);
  });

  it('cdef classes, their methods, and the base a class extends', () => {
    expect(node('class', 'Offset')?.startLine).toBe(117);
    expect(node('method', 'Offset::__init__')?.signature).toBe('(self, int64_t n=1, bint normalize=False)');
    expect(node('method', 'Offset::copy')).toBeDefined();
    expect(node('method', 'Offset::_is_normalized')?.signature).toBe('(self, datetime dt)');
    expect(node('method', 'WeekOffset::_get_offset_day')?.signature).toBe('(self, datetime other)');
    expect(node('method', 'WeekOffset::apply')?.signature).toBe('(self, Offset other not None)');
    expect(refs('extends')).toEqual(['Offset']);
  });

  it('structs, unions and enums keep their kinds, read from the text as written', () => {
    // cdef, packed, ctypedef, and a C name string after the name.
    for (const name of ['Moments', 'Packed', 'pair_struct', 'named_t']) expect(node('struct', name), name).toBeDefined();
    for (const name of ['Number', 'raw_t']) expect(node('union', name), name).toBeDefined();
    for (const name of ['Resolution', 'Inline', 'Flags', 'Visibility']) expect(node('enum', name), name).toBeDefined();
    // Only a cdef class is a class.
    expect(result.nodes.filter((n) => n.kind === 'class').map((n) => n.name)).toEqual(['Offset', 'WeekOffset']);
    expect(result.nodes.some((n) => n.name === 'Forward')).toBe(false); // a forward declaration
  });

  it("an enum's members: assigned, bare, on one line, with trailing commas", () => {
    const members = (owner: string): string[] =>
      result.nodes.filter((n) => n.kind === 'enum_member' && n.qualifiedName.startsWith(`${owner}::`)).map((n) => n.name);
    expect(members('Resolution')).toEqual(['RESO_NS', 'RESO_US']);
    expect(members('Inline')).toEqual(['RED', 'GREEN']);
    expect(members('Flags')).toEqual(['FLAG_A', 'FLAG_B']);
    expect(members('Visibility')).toEqual(['HIDDEN', 'SHOWN']);
    expect(node('enum_member', 'Inline::GREEN')).toMatchObject({ startLine: 61, startColumn: 23 });
    // A struct's fields are not members.
    expect(result.nodes.some((n) => n.name === 'mean' || n.name === 'm2')).toBe(false);
  });

  it('ctypedef aliases and fused types are type aliases, signed as written', () => {
    const aliases = Object.fromEntries(result.nodes.filter((n) => n.kind === 'type_alias').map((n) => [n.name, n.signature]));
    expect(aliases).toEqual({
      uint64_alias: 'ctypedef unsigned long long uint64_alias',
      scale_func: 'ctypedef double (*scale_func)(double value) noexcept nogil',
      pair_t: 'ctypedef (int64_t, int64_t) pair_t',
      numeric_t: 'ctypedef fused numeric_t:',
      // The comment is left out; a C name string is kept.
      index_t: 'ctypedef public int64_t index_t',
      name_t: 'ctypedef const char* name_t "const char *"',
      vec_t: 'ctypedef double vec_t[4]',
      // In an extern block, over the lines its parameter list spans.
      read_callback: 'ctypedef char* (*read_callback)(void *src, size_t nbytes,\n                                    int *status)',
      // A struct's or a union's alias, with no body of its own.
      tm_t: 'ctypedef struct tm tm_t',
      tz_t: 'ctypedef union tz_u tz_t',
    });
  });

  it('a .py file keeps the kinds the tree gives, whatever its text says', () => {
    const py = extractFromSource('src/plain.py', 'class Moments:\n    pass\n\nalias = ...\n');
    expect(py.nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind}:${n.name}`)).toEqual(['class:Moments', 'variable:alias']);
  });

  it('DEF constants are module names; an anonymous enum\'s members are the file\'s enum members', () => {
    expect(node('variable', 'BUFFER_SIZE')?.signature).toBe('= 64');
    for (const name of ['MAX_DEPTH', 'ERROR_OVERFLOW', 'ERROR_INVALID_CHARS', 'CALLING_READ_FAILED']) {
      expect(node('enum_member', name), name).toBeDefined(); // qualified by no enum
    }
    expect(result.nodes.some((n) => n.kind === 'variable' && n.name === 'MAX_DEPTH')).toBe(false);
  });

  it('module-level cdef declarations with a value, in a block or alone', () => {
    expect(node('variable', '_counter')?.signature).toBe('= 0');
    expect(node('variable', '_cache')?.signature).toBe('= {}');
    expect(node('variable', '_no_input')?.signature).toBe('= object()');
    expect(node('variable', 'SCALE')?.signature).toBe('= 1.5');
  });

  it('cimports are imports; an include yields nothing', () => {
    expect(refs('imports')).toEqual(
      expect.arrayContaining(['cython', 'numpy', 'int64_t', 'INT64_MAX', '.np_datetime', 'npy_datetimestruct', 'pydatetime_to_dt64'])
    );
    expect(result.nodes.some((n) => n.name.includes('helpers'))).toBe(false);
  });

  it("an extern block's types and functions, signed as written; its variables and C++ classes yield nothing", () => {
    // `cdef extern from "h.h" nogil:`, `from *` with verbatim C, `namespace "pd"`.
    expect(node('struct', 'pandas_datetime_struct')?.startLine).toBe(44);
    expect(node('struct', 'tokenizer_t')).toBeDefined();
    expect(node('union', 'value_t')).toBeDefined();
    expect(node('enum', 'ParserState')).toBeDefined();
    expect(result.nodes.filter((n) => n.qualifiedName.startsWith('ParserState::')).map((n) => n.name)).toEqual([
      'START_RECORD', 'START_FIELD', 'IN_FIELD',
    ]);
    expect(node('type_alias', 'read_callback')?.signature).toBe(
      'ctypedef char* (*read_callback)(void *src, size_t nbytes,\n                                    int *status)'
    );
    const functions = Object.fromEntries(
      result.nodes.filter((n) => n.kind === 'function' && !n.signature?.startsWith('(')).map((n) => [n.name, n.signature])
    );
    expect(functions).toEqual({
      make_ordinal: 'int64_t make_ordinal(pandas_datetime_struct* dts)',
      add_one: 'int add_one(int x) nogil',
      tokenize_nrows: 'int tokenize_nrows(\n        tokenizer_t *self, uint64_t nrows\n    ) except -1',
      to_tm: 'struct tm* to_tm(int64_t stamp)',
      split_lines: 'vector[int] split_lines(const char *text)',
    });
    for (const name of ['LIMIT', 'NPY_DATETIME_NAT', '_MIN_DTS', '_MAX_DTS', 'Buffer', 'size', 'tm']) {
      expect(result.nodes.some((n) => n.name === name), name).toBe(false);
    }
  });

  it('calls through casts, address-of and f-strings, and decorators', () => {
    const calls = refs('calls');
    expect(calls).toEqual(
      expect.arrayContaining(['cython.boundscheck', 'cython.wraparound', 'malloc', 'free', 'pydatetime_to_dt64', '_check', 'shift_value', 'scale'])
    );
  });
});

describe('Cython: what a file yields, shape by shape', () => {
  const saved = process.env.CODEGRAPH_KERNEL;
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['python']);
  });

  /** `kind:qualifiedName` of each node but the file, from the wasm extractor. */
  function yields(file: string, source: string): string[] {
    process.env.CODEGRAPH_KERNEL = '0';
    try {
      const result = extractFromSource(file, source);
      expect(result.errors, file).toEqual([]);
      return result.nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind}:${n.qualifiedName}`);
    } finally {
      if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
      else process.env.CODEGRAPH_KERNEL = saved;
    }
  }

  it("a .pxd class's inline method is no module-level function", () => {
    expect(yields('m.pxd', 'cdef class A:\n    cdef int x\n    cdef inline int get(self):\n        return self.x\n\ncdef inline int free(int y):\n    return y\n')).toEqual([
      'function:free',
    ]);
  });

  it('`ctypedef struct tm tm_t` (and union, enum) is a type alias, in an extern block or not', () => {
    process.env.CODEGRAPH_KERNEL = '0';
    const result = extractFromSource('m.pyx', 'ctypedef struct tm tm_t\ncdef extern from "t.h":\n    ctypedef union u u_t\n    ctypedef enum color color_t\n');
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = saved;
    expect(result.nodes.filter((n) => n.kind === 'type_alias').map((n) => [n.name, n.signature])).toEqual([
      ['tm_t', 'ctypedef struct tm tm_t'],
      ['u_t', 'ctypedef union u u_t'],
      ['color_t', 'ctypedef enum color color_t'],
    ]);
  });

  it("an enum's members separated by commas, on their own line or after the colon", () => {
    expect(yields('m.pyx', 'cdef enum E:\n    A = 1, B = 2\n    C\n')).toEqual(['enum:E', 'enum_member:E::A', 'enum_member:E::B', 'enum_member:E::C']);
    expect(yields('m.pyx', 'cdef enum F: X = 1, Y = 2\n')).toEqual(['enum:F', 'enum_member:F::X', 'enum_member:F::Y']);
  });

  it("a BOM before line 1's Cython statement", () => {
    expect(yields('m.pyx', '\uFEFFcdef int f(int x):\n    return x\n')).toEqual(['function:f']);
    expect(yields('m.pyx', '\uFEFFcimport numpy as cnp\n')).toEqual(['import:numpy']);
  });
});

describe('Cython: resolution across .py, .pyx and .pxd', () => {
  let tempDir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cython-'));
    cg = undefined;
  });

  afterEach(() => {
    if (cg) cg.destroy();
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function write(files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(tempDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
  }

  /** `kind` edges leaving `name` in `file`, as `kind:name@file` of each target. */
  function targets(name: string, file: string, kind: string): string[] {
    const src = cg!.getNodesInFile(file).find((n) => n.name === name);
    expect(src, `${name} in ${file}`).toBeDefined();
    return cg!
      .getOutgoingEdges(src!.id)
      .filter((e) => e.kind === kind)
      .map((e) => cg!.getNode(e.target)!)
      .map((n) => `${n.kind}:${n.name}@${n.filePath.replace(/\\/g, '/')}`)
      .sort();
  }

  it("a call to a C function reaches the declaration its cimport names, not a same-named C definition", async () => {
    write({
      'pkg/__init__.py': '',
      'pkg/_libs/__init__.py': '',
      'pkg/_libs/dt.pxd': `from libc.stdint cimport int64_t

cdef extern from "dt.h" nogil:
    ctypedef struct dts_t:
        int64_t year
    int64_t to_ordinal_c(dts_t *d)
`,
      'pkg/_libs/src/dt.c': '#include <stdint.h>\ntypedef struct { int64_t year; } dts_t;\nint64_t to_ordinal_c(dts_t *d) { return d->year * 365; }\n',
      'pkg/_libs/user.pyx': `from pkg._libs.dt cimport dts_t, to_ordinal_c


def run():
    cdef dts_t d
    return to_ordinal_c(&d)
`,
    });
    cg = await CodeGraph.init(tempDir, { index: true });

    expect(targets('run', 'pkg/_libs/user.pyx', 'calls')).toEqual(['function:to_ordinal_c@pkg/_libs/dt.pxd']);
    expect(targets('user.pyx', 'pkg/_libs/user.pyx', 'imports')).toEqual([
      'file:dt.pxd@pkg/_libs/dt.pxd',
      'function:to_ordinal_c@pkg/_libs/dt.pxd',
      'struct:dts_t@pkg/_libs/dt.pxd',
    ]);
    const declared = cg.getNodesInFile('pkg/_libs/dt.pxd').find((n) => n.name === 'to_ordinal_c')!;
    expect(declared).toMatchObject({ kind: 'function', signature: 'int64_t to_ordinal_c(dts_t *d)' });
    // The C definition keeps its own node, and no edge from Cython.
    const defined = cg.getNodesInFile('pkg/_libs/src/dt.c').find((n) => n.name === 'to_ordinal_c')!;
    expect(defined.kind).toBe('function');
    expect(cg.getIncomingEdges(defined.id).filter((e) => e.kind === 'calls')).toEqual([]);
  });

  it('a parameter or a cdef local shadows a module-level name, whatever C type it is declared with', async () => {
    write({
      'pkg/__init__.py': '',
      'pkg/a.pyx': `def get():
    return 1


def make():
    return None


cdef int f(object get):
    return get()


def g(get):
    return get()


def k(int64_t get):
    return get()


cpdef int h(int x):
    cdef object get = make()
    return get()


cdef int u():
    return get()
`,
    });
    cg = await CodeGraph.init(tempDir, { index: true });
    const A = 'pkg/a.pyx';
    for (const shadowed of ['f', 'g', 'k']) expect(targets(shadowed, A, 'calls'), shadowed).toEqual([]);
    expect(targets('h', A, 'calls')).toEqual([`function:make@${A}`]);
    expect(targets('u', A, 'calls')).toEqual([`function:get@${A}`]);
  });

  it("a .pxd class's inline method is not a module-level name a cimport or a bare call reaches", async () => {
    write({
      'pkg/__init__.py': '',
      'pkg/m.pxd': 'cdef class A:\n    cdef int x\n    cdef inline int get(self):\n        return self.x\n',
      'pkg/m.pyx': 'cdef class A:\n    def run(self):\n        return self.get()\n',
      'pkg/user.pyx': 'from pkg.m cimport get\n\n\ndef use():\n    return get()\n',
    });
    cg = await CodeGraph.init(tempDir, { index: true });
    expect(cg.getNodesInFile('pkg/m.pxd').filter((n) => n.name === 'get')).toEqual([]);
    expect(targets('use', 'pkg/user.pyx', 'calls')).toEqual([]);
  });

  it('`__init__.pxd` and `__init__.pyx` make a package, which they are the module of', async () => {
    write({
      'pkg/__init__.pxd': 'cdef inline int twice(int x):\n    return 2 * x\n',
      'pkg/mod.pyx': 'from pkg cimport twice\n\n\ndef run():\n    return twice(2)\n',
      'pkg/sub/__init__.pyx': 'def hello():\n    return 1\n',
      'app.py': 'from pkg.sub import hello\n\n\ndef main():\n    return hello()\n',
      // Same-named decoys: only the package's own module can pick the right one.
      'other/__init__.py': 'def twice(x):\n    return x\n\n\ndef hello():\n    return 0\n',
    });
    cg = await CodeGraph.init(tempDir, { index: true });
    expect(targets('mod.pyx', 'pkg/mod.pyx', 'imports')).toEqual(['file:__init__.pxd@pkg/__init__.pxd', 'function:twice@pkg/__init__.pxd']);
    expect(targets('run', 'pkg/mod.pyx', 'calls')).toEqual(['function:twice@pkg/__init__.pxd']);
    expect(targets('main', 'app.py', 'calls')).toEqual(['function:hello@pkg/sub/__init__.pyx']);

    // A sync re-opens a package by its dotted name, never `pkg.__init__`.
    const files = ['pkg/__init__.pxd', 'pkg/mod.pyx', 'pkg/sub/__init__.pyx', 'app.py', 'other/__init__.py'];
    const context = { getAllFiles: () => files, fileExists: () => false, readFile: () => null } as unknown as Parameters<typeof pythonReopenScope>[0];
    const scope = pythonReopenScope(context, ['pkg/__init__.pxd', 'pkg/sub/__init__.pyx']);
    expect(scope.moduleLeaves.sort()).toEqual(['pkg', 'sub']);
    expect(scope.sourceDirs.sort()).toEqual(['pkg', 'pkg/sub']);
  });

  it('a .py import reaches the .pyx; a cimport reaches the .pyx implementation or the .pxd-only name', async () => {
    write({
      'pkg/__init__.py': '',
      'pkg/_libs/__init__.py': '',
      'pkg/_libs/tslibs/__init__.py': '',
      'pkg/tseries/__init__.py': '',
      'pkg/_libs/tslibs/np_datetime.pxd': `from libc.stdint cimport int64_t

cdef enum DtypeCode:
    CODE_NS = 1
    CODE_US = 2

cdef struct dtstruct:
    int64_t year

cdef int64_t to_ordinal(dtstruct* dts) except? -1

cdef inline bint is_leap(int64_t year) noexcept nogil:
    return year % 4 == 0

cdef class Holder:
    cdef readonly int64_t value
    cpdef int64_t get(self)
`,
      'pkg/_libs/tslibs/np_datetime.pyx': `cdef int64_t to_ordinal(dtstruct* dts) except? -1:
    return dts.year * 365


cdef class Holder:
    cpdef int64_t get(self):
        return self.value
`,
      'pkg/_libs/tslibs/offsets.pyx': `from .np_datetime cimport DtypeCode, Holder, dtstruct, is_leap, to_ordinal


cdef class WeekOfMonth:
    cpdef int64_t _get_offset_day(self, dtstruct* dts) except? -1:
        if is_leap(dts.year):
            return to_ordinal(dts)
        return <int64_t>DtypeCode.CODE_NS

    def holder(self):
        return Holder()
`,
      'pkg/tseries/offsets.py': `from pkg._libs.tslibs.offsets import WeekOfMonth


def make():
    return WeekOfMonth()
`,
      // A same-named class elsewhere: only the import can pick the right one.
      'other/__init__.py': '',
      'other/offsets.py': 'class WeekOfMonth:\n    pass\n',
    });
    cg = await CodeGraph.init(tempDir, { index: true });

    const OFFSETS = 'pkg/_libs/tslibs/offsets.pyx';
    const PXD = 'pkg/_libs/tslibs/np_datetime.pxd';
    const PYX = 'pkg/_libs/tslibs/np_datetime.pyx';

    expect(targets('offsets.py', 'pkg/tseries/offsets.py', 'imports')).toEqual([
      `class:WeekOfMonth@${OFFSETS}`,
      `file:offsets.pyx@${OFFSETS}`,
    ]);
    expect(targets('make', 'pkg/tseries/offsets.py', 'instantiates')).toEqual([`class:WeekOfMonth@${OFFSETS}`]);

    // A name the .pyx defines resolves there; one only the .pxd defines (an
    // enum, a struct, an inline function) resolves to the .pxd.
    expect(targets('offsets.pyx', OFFSETS, 'imports')).toEqual([
      `class:Holder@${PYX}`,
      `enum:DtypeCode@${PXD}`,
      `file:np_datetime.pyx@${PYX}`,
      `function:is_leap@${PXD}`,
      `function:to_ordinal@${PYX}`,
      `struct:dtstruct@${PXD}`,
    ]);
    expect(targets('_get_offset_day', OFFSETS, 'calls')).toEqual([`function:is_leap@${PXD}`, `function:to_ordinal@${PYX}`]);
    expect(targets('holder', OFFSETS, 'instantiates')).toEqual([`class:Holder@${PYX}`]);

    // The .pxd's prototypes and class declaration are not a second definition.
    const pxdNodes = cg.getNodesInFile(PXD).map((n) => `${n.kind}:${n.name}`).sort();
    expect(pxdNodes).toEqual([
      'enum:DtypeCode',
      'enum_member:CODE_NS',
      'enum_member:CODE_US',
      'file:np_datetime.pxd',
      'function:is_leap',
      'import:libc.stdint',
      'struct:dtstruct',
    ]);
  });
});
