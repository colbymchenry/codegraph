/**
 * Kernel↔wasm VB.NET extraction parity.
 *
 * Asserts the native walker (codegraph-kernel/src/vbnet.rs) produces the SAME
 * ExtractionResult as the wasm TreeSitterExtractor — nodes, edges and
 * unresolved refs as full objects, IN EMISSION ORDER (resolution reads refs
 * in row order, so an order change is a graph change) — over the checked-in
 * torture fixtures:
 *
 *  - Torture.vb — the file-wide namespace (imports above it, a second
 *    namespace under it), the import-alias quirks, Inherits/Implements
 *    (incl. the nested-generic `Base)` name), fields (always `field`, each
 *    declarator walked), events and the Custom Event hook, the `New`
 *    constructor hook, properties walked whole (attributes, initializers,
 *    `As New`, Get/Set), interface members and events, the call zoo
 *    (`Me.`/`MyBase.`/`MyClass.` dropped, With-block receivers, split `New`),
 *    instantiation shapes (generics in parentheses, constructor-shaped array
 *    creations), member reads with typed receivers (`{T}`), operators and
 *    enums walked in dispatch mode, return types, docstrings.
 *  - TortureTopLevel.vb — top-level statements (variables with no
 *    initializer walk, calls to the file node), class-level statements and a
 *    file with no final newline (the preParse the route point hoists).
 *
 * CRLF and no-final-newline variants are derived in memory so no checkout
 * can normalize them away. The full-repo sweep lives in
 * scripts/kernel-parity.mjs; this suite keeps the invariant in `npm test`.
 * Skips when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1 turns that
 * into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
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

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel VB.NET extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['vbnet']);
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

  function assertParity(filePath: string, source: string, minNodes = 3): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'vbnet');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'vbnet');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaWasm;
  }

  const FIXTURES: Array<{ file: string; minNodes: number }> = [
    { file: 'Torture.vb', minNodes: 60 },
    { file: 'TortureTopLevel.vb', minNodes: 10 },
  ];

  const withoutFinalNewline = (s: string) => s.replace(/(?:\r?\n)+$/, '');

  for (const { file, minNodes } of FIXTURES) {
    const read = () => fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8').replace(/\r\n/g, '\n');

    it(`${file}: namespaces, members, calls, reads, quirks`, () => {
      assertParity(`fixtures/${file}`, read(), minNodes);
    });

    it(`${file} CRLF parity`, () => {
      assertParity(`fixtures/${file} (crlf)`, read().replace(/\n/g, '\r\n'), minNodes);
    });

    // The grammar has no end-of-file token: preParse appends the newline,
    // at the route point for the kernel and in the extractor for wasm.
    it(`${file} without a final newline (LF and CRLF)`, () => {
      const lf = withoutFinalNewline(read());
      const viaWasm = assertParity(`fixtures/${file} (no-eol)`, lf, minNodes);
      assertParity(`fixtures/${file} (crlf no-eol)`, withoutFinalNewline(read().replace(/\n/g, '\r\n')), minNodes);
      // The file node counts the appended newline on both arms.
      expect(viaWasm.nodes[0]!.endLine).toBe(lf.split('\n').length + 1);
    });
  }

  // Cheap pins for quirks a future grammar or reference change would move;
  // parity is the assertion, the wasm arm is the behavior oracle.
  const MICROS: Array<{ name: string; source: string; minNodes: number }> = [
    {
      name: 'import alias to a generic target records the alias',
      source: 'Imports Gen = List(Of String)\nImports Q = A.B(Of C)\n',
      minNodes: 3,
    },
    {
      name: 'nested generic inheritance keeps a closing parenthesis',
      source: 'Class C\n    Inherits Base(Of Outer(Of Inner))\n    Implements I(Of A).J, Global.K\nEnd Class\n',
      minNodes: 2,
    },
    {
      name: 'modifiers decide visibility and signature',
      source: [
        'Public Class C',
        '    Protected Friend Shared ReadOnly A As Integer = 1',
        '    Private Protected Async Function F() As Task(Of C)',
        '        Return Nothing',
        '    End Function',
        '    FRIEND Property P As String',
        '    <Attr(Make())> Public Property Q As New List(Of C)',
        'End Class',
        '',
      ].join('\n'),
      minNodes: 5,
    },
    {
      name: 'with blocks nest and initializers read through their object',
      source: [
        'Class C',
        '    Sub M()',
        '        With a.b',
        '            .c = 1',
        '            With .d',
        '                .e()',
        '                .f.g = New T With {.h = .i, .j = New With {.k = .l}}',
        '            End With',
        '        End With',
        '        Dim x = (New System.Text.StringBuilder).Length',
        '        Dim y = (DirectCast(o, My.Thing)).Value + CType(p, Ns.T).Value',
        '    End Sub',
        'End Class',
        '',
      ].join('\n'),
      minNodes: 3,
    },
    {
      name: 'statements outside any method: file level, class level, operators',
      source: [
        'Dim a = F(), b As New G',
        'H.I()',
        'Class C',
        '    Dim d = J()',
        '    K.L()',
        '    Public Shared Operator -(x As C) As C',
        '        Return M(x).N',
        '    End Operator',
        'End Class',
        '',
      ].join('\n'),
      minNodes: 4,
    },
    {
      name: 'non-ASCII names keep UTF-16 columns',
      source: 'Class Ünï\n    Function Résumé(é As Integer) As Café\n        Return Façade.Créer(é)\n    End Function\nEnd Class\n',
      minNodes: 3,
    },
  ];

  for (const m of MICROS) {
    it(`micro: ${m.name}`, () => {
      assertParity(`micro/${m.name.replace(/[^a-z0-9]+/gi, '-')}.vb`, m.source, m.minNodes);
    });
  }

  // A file with a parse error is read natively when it is all ASCII (policy Ascii, on the UTF-16
  // parse that is the reference's own tree); the same text with one character outside ASCII still
  // defers to the wasm extractor (the grammar's scanner asks the platform about characters).
  it('an all-ASCII file with a parse error extracts at parity; one outside ASCII defers', () => {
    const broken = 'Class F\n    Sub M()\n        x!Key = 1\n    End Sub\nEnd Class\n';
    const result = assertParity('src/Broken.vb', broken, 3);
    expect(result.nodes.some((n) => n.kind === 'file')).toBe(true);

    const wide = broken.replace('x!Key', 'x!Kéy');
    expect(wide).not.toBe(broken);
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtract('src/BrokenWide.vb', wide, 'vbnet')).toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/BrokenWide.vb', wide, 'vbnet');
    delete process.env.CODEGRAPH_KERNEL;
    expect(viaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
  });
});
