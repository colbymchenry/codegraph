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
    expect(line('cdef extern from "x.h":\n    int f(int)\n')).toBe('pass                   \n              \n');
    // A struct nested in a `cdef:` block's anonymous enum and struct.
    expect(line('cdef:\n    enum:\n        LIMIT = 8\n    int64_t n = 0\n')).toBe('if 1:\n    if 1:\n        LIMIT = 8\n    n         = 0\n');
    // A .pxd's class body declares; its `cdef class` is the .pyx's to index.
    expect(line('cdef class A:\n    cpdef int f(self)\n', 'm.pxd')).toBe('if 1        :\n    pass             \n');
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
    });
  });

  it('a .py file keeps the kinds the tree gives, whatever its text says', () => {
    const py = extractFromSource('src/plain.py', 'class Moments:\n    pass\n\nalias = ...\n');
    expect(py.nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind}:${n.name}`)).toEqual(['class:Moments', 'variable:alias']);
  });

  it('module names: an anonymous enum\'s members and DEF constants', () => {
    expect(node('variable', 'MAX_DEPTH')?.signature).toBe('= 32');
    expect(node('variable', 'BUFFER_SIZE')?.signature).toBe('= 64');
  });

  it('module-level cdef declarations with a value, in a block or alone', () => {
    expect(node('variable', '_counter')?.signature).toBe('= 0');
    expect(node('variable', '_cache')?.signature).toBe('= {}');
    expect(node('variable', '_no_input')?.signature).toBe('= object()');
    expect(node('variable', 'SCALE')?.signature).toBe('= 1.5');
  });

  it('cimports are imports; an extern block and an include yield nothing', () => {
    expect(refs('imports')).toEqual(
      expect.arrayContaining(['cython', 'numpy', 'int64_t', 'INT64_MAX', '.np_datetime', 'npy_datetimestruct', 'pydatetime_to_dt64'])
    );
    expect(result.nodes.some((n) => n.name === 'make_ordinal' || n.name === 'pandas_datetime_struct')).toBe(false);
    expect(result.nodes.some((n) => n.name.includes('helpers'))).toBe(false);
  });

  it('calls through casts, address-of and f-strings, and decorators', () => {
    const calls = refs('calls');
    expect(calls).toEqual(
      expect.arrayContaining(['cython.boundscheck', 'cython.wraparound', 'malloc', 'free', 'pydatetime_to_dt64', '_check', 'shift_value', 'scale'])
    );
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
