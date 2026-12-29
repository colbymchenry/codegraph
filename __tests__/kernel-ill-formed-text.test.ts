/**
 * A text that is not well-formed UTF-16 is the TypeScript engine's.
 *
 * The native kernel receives a file's text through N-API as UTF-8, which
 * cannot hold half of a surrogate pair: the kernel would read U+FFFD where
 * the reference (the TypeScript engine, CODEGRAPH_KERNEL=0) reads the string
 * as it is, and a name, docstring, signature or import specifier holding the
 * half would differ. No file read from disk holds one (a UTF-8 decode writes
 * U+FFFD itself); a string made in memory and passed to `extractFromSource`
 * can. So `tryKernelExtract` and `tryKernelExtractRaw` hand no such text to
 * the kernel: they return null before it is asked, and the reference reads
 * the text.
 *
 * Each case puts a lone high half, a lone low half and a pair written
 * backwards in a place that reaches the result (asserted: the reference's
 * result holds the units), for languages of different walkers and for a
 * Svelte document; the same text with a whole pair there is still the
 * kernel's, and equal to the reference. Skips when no kernel binary is
 * staged; CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure
 * (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { EXTRACTORS } from '../src/extraction/languages';
import {
  getKernel,
  tryKernelExtract,
  tryKernelExtractRaw,
  takeDeferredPreParse,
  kernelDeferred,
  kernelRoutes,
  decodeExtractBuffers,
} from '../src/extraction/kernel';
import type { KernelModule } from '../src/extraction/kernel/loader';
import type { ExtractionResult, Language } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

/** Full objects in emission order — only the wall-clock timestamp is dropped. */
function ordered(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

function expectSame(label: string, actual: ExtractionResult, expected: ExtractionResult): void {
  const a = ordered(actual);
  const e = ordered(expected);
  expect(a.nodes, `${label}: nodes`).toEqual(e.nodes);
  expect(a.edges, `${label}: edges`).toEqual(e.edges);
  expect(a.refs, `${label}: refs`).toEqual(e.refs);
  expect(JSON.stringify(actual.errors), `${label}: errors`).toBe(JSON.stringify(expected.errors));
}

/** The units as JSON.stringify writes a result holding them (a lone half is escaped). */
function written(units: string): string {
  return JSON.stringify(units).slice(1, -1);
}

/**
 * Per language, a text with `@` where the units go, in a place that reaches
 * the result: an import specifier, a docstring, a doc comment. Walkers of
 * different families: the TypeScript/JavaScript walker, Python's, Go's,
 * Java's, Rust's, C#'s, PHP's, Pascal's (whose signatures read the source as
 * written, handed to the kernel beside the parsed text) and a Svelte
 * document, read by the kernel whole with its script as a part.
 */
const CASES: Array<{ language: Language; file: string; text: string }> = [
  { language: 'javascript', file: 'src/a.js', text: 'import x from "./@";\nexport const y = x;\n' },
  { language: 'typescript', file: 'src/b.ts', text: 'import { x } from "./@";\nexport function f(): void { x(); }\n' },
  { language: 'python', file: 'src/c.py', text: 'def f():\n    """doc @ here"""\n    return g()\n' },
  { language: 'go', file: 'src/d.go', text: 'package p\n\n// F does @.\nfunc F() string { return g() }\n' },
  { language: 'java', file: 'src/E.java', text: '/** doc @ */\npublic class E { void m() { n(); } }\n' },
  { language: 'rust', file: 'src/f.rs', text: '/// doc @\npub fn f() { g(); }\n' },
  { language: 'csharp', file: 'src/G.cs', text: '/// <summary>doc @</summary>\npublic class G { void M() { N(); } }\n' },
  { language: 'php', file: 'src/h.php', text: '<?php\n/** doc @ */\nfunction f() { return g(); }\n' },
  { language: 'pascal', file: 'src/u.pas', text: "unit u;\ninterface\nprocedure P(const S: string = '@');\nimplementation\nprocedure P(const S: string = '@');\nbegin\n  Q(S);\nend;\nend.\n" },
  { language: 'svelte', file: 'src/App.svelte', text: '<script>\n  import x from "./@";\n  let a = f(x);\n</script>\n<p>{a}</p>\n' },
];

/** The ill-formed units: a lone high half, a lone low half, a pair written backwards. */
const ILL_FORMED: Array<[string, string]> = [
  ['a lone high half', '\uD83D'],
  ['a lone low half', '\uDE00'],
  ['a pair written backwards', '\uDE00\uD83D'],
];
/** The control: a whole pair (U+1F600). */
const WHOLE_PAIR = '😀';

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/**
 * Counts the kernel's extract calls while `fn` runs: a file (`extractFile`,
 * or `extractFileAsWritten` for a language whose preParse the kernel applies
 * itself) or a document.
 */
function kernelCalls<T>(fn: () => T): { value: T; calls: number } {
  const kernel = getKernel() as KernelModule;
  const extractFile = kernel.extractFile;
  const extractFileAsWritten = kernel.extractFileAsWritten;
  const extractDocument = kernel.extractDocument;
  let calls = 0;
  kernel.extractFile = ((...args: Parameters<KernelModule['extractFile']>) => {
    calls++;
    return extractFile.apply(kernel, args);
  }) as KernelModule['extractFile'];
  if (extractFileAsWritten) {
    kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) => {
      calls++;
      return extractFileAsWritten.apply(kernel, args);
    }) as KernelModule['extractFileAsWritten'];
  }
  if (extractDocument) {
    kernel.extractDocument = ((...args: Parameters<NonNullable<KernelModule['extractDocument']>>) => {
      calls++;
      return extractDocument.apply(kernel, args);
    }) as KernelModule['extractDocument'];
  }
  try {
    return { value: fn(), calls };
  } finally {
    kernel.extractFile = extractFile;
    if (extractFileAsWritten) kernel.extractFileAsWritten = extractFileAsWritten;
    if (extractDocument) kernel.extractDocument = extractDocument;
  }
}

function reference(file: string, text: string, language: Language): ExtractionResult {
  process.env.CODEGRAPH_KERNEL = '0';
  try {
    return extractFromSource(file, text, language);
  } finally {
    delete process.env.CODEGRAPH_KERNEL;
  }
}

describe.skipIf(!kernelBuilt)('a text that is not well-formed UTF-16 is the reference\'s', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages([...new Set(CASES.map((c) => c.language)), 'typescript', 'javascript']);
  });

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('every case is routed to the kernel', () => {
    for (const { language } of CASES) expect(kernelRoutes(language), language).toBe(true);
  });

  it.each([...ILL_FORMED, ['a whole pair', WHOLE_PAIR] as const])('passes a path containing %s losslessly', (what, units) => {
    const name = `file-${units}.ts`;
    const filePath = `src/${name}`;
    const source = 'export function f() { return 42; }\n';
    const expected = reference(filePath, source, 'typescript');
    const direct = kernelCalls(() => tryKernelExtract(filePath, source, 'typescript'));
    const raw = kernelCalls(() => tryKernelExtractRaw(filePath, source, 'typescript'));
    const routed = kernelCalls(() => extractFromSource(filePath, source, 'typescript'));

    if (units === WHOLE_PAIR) {
      expect(direct.calls).toBe(1);
      expect(raw.calls).toBe(1);
      expect(routed.calls).toBe(1);
      expectSame(what, direct.value!, expected);
      expectSame(what, decodeExtractBuffers(raw.value!.buffers as Parameters<typeof decodeExtractBuffers>[0], filePath, 'typescript'), expected);
    } else {
      expect(direct, 'tryKernelExtract').toEqual({ value: null, calls: 0 });
      expect(raw, 'tryKernelExtractRaw').toEqual({ value: null, calls: 0 });
      expect(routed.calls).toBe(0);
    }
    expectSame(what, routed.value, expected);
    expect(routed.value.nodes.find((node) => node.kind === 'file')).toMatchObject({
      name, filePath, qualifiedName: filePath, id: `file:${filePath}`,
    });
  });

  for (const { language, file, text: template } of CASES) {
    describe(language, () => {
      for (const [what, units] of ILL_FORMED) {
        it(`${what}: the kernel is not asked, and the result is the reference's`, () => {
          // A path of its own per case, so no memo slot of another case can answer.
          const filePath = file.replace(/(\.[a-z]+)$/, `-${units.charCodeAt(0).toString(16)}-${units.length}$1`);
          const text = template.replaceAll('@', units);
          expect(text.isWellFormed()).toBe(false);

          const expected = reference(filePath, text, language);
          // The units reach the result, so a kernel reading U+FFFD there would differ.
          expect(JSON.stringify(expected), `${what} reaches the result`).toContain(written(units));

          const direct = kernelCalls(() => tryKernelExtract(filePath, text, language));
          expect(direct.value, 'tryKernelExtract').toBeNull();
          expect(direct.calls, 'kernel calls from tryKernelExtract').toBe(0);
          // Nothing was remembered for the file: no memo slot was written.
          expect(takeDeferredPreParse(filePath, text, language)).toBeNull();
          expect(kernelDeferred(filePath, text, language)).toBe(false);

          const raw = kernelCalls(() => tryKernelExtractRaw(filePath, text, language));
          expect(raw.value, 'tryKernelExtractRaw').toBeNull();
          expect(raw.calls, 'kernel calls from tryKernelExtractRaw').toBe(0);

          const routed = kernelCalls(() => extractFromSource(filePath, text, language));
          expect(routed.calls, 'kernel calls from extractFromSource').toBe(0);
          expectSame(`${language}, ${what}`, routed.value, expected);
        });
      }

      it('a whole pair in the same place is still read by the kernel, and equals the reference', () => {
        const filePath = file.replace(/(\.[a-z]+)$/, '-pair$1');
        const text = template.replaceAll('@', WHOLE_PAIR);
        expect(text.isWellFormed()).toBe(true);

        const expected = reference(filePath, text, language);
        expect(JSON.stringify(expected), 'the pair reaches the result').toContain(WHOLE_PAIR);

        const direct = kernelCalls(() => tryKernelExtract(filePath, text, language));
        expect(direct.value, 'tryKernelExtract').not.toBeNull();
        expect(direct.calls, 'kernel calls from tryKernelExtract').toBe(1);
        expectSame(`${language}, whole pair, tryKernelExtract`, direct.value!, expected);

        const raw = kernelCalls(() => tryKernelExtractRaw(filePath, text, language));
        expect(raw.value, 'tryKernelExtractRaw').not.toBeNull();
        expect(raw.calls, 'kernel calls from tryKernelExtractRaw').toBe(1);
        const decoded = decodeExtractBuffers(raw.value!.buffers as Parameters<typeof decodeExtractBuffers>[0], filePath, language);
        expectSame(`${language}, whole pair, tryKernelExtractRaw`, decoded, expected);

        const routed = kernelCalls(() => extractFromSource(filePath, text, language));
        expect(routed.calls, 'kernel calls from extractFromSource').toBe(1);
        expectSame(`${language}, whole pair, routed`, routed.value, expected);
      });
    });
  }

  it('a preParse that leaves a half of a pair is caught on the text the kernel would be given', () => {
    // No hook in the engine does this today; the rule checks the hook's output
    // all the same, since that is the text the kernel parses.
    const extractor = EXTRACTORS.go!;
    const own = extractor.preParse;
    expect(own).toBeUndefined();
    extractor.preParse = (source: string) => source.replace('ZZ', '\uD83DZ');
    try {
      const text = 'package p\n\n// F does ZZ.\nfunc F() string { return g() }\n';
      expect(text.isWellFormed()).toBe(true);
      const direct = kernelCalls(() => tryKernelExtract('src/hook.go', text, 'go'));
      expect(direct.value).toBeNull();
      expect(direct.calls).toBe(0);
      const raw = kernelCalls(() => tryKernelExtractRaw('src/hook.go', text, 'go'));
      expect(raw.value).toBeNull();
      expect(raw.calls).toBe(0);
    } finally {
      delete extractor.preParse;
    }
  });
});
