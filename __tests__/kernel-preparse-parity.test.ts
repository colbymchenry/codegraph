/**
 * The pre-parse hooks in the native kernel (docs/design/kernel-preparse.md).
 *
 * A language's `preParse` rewrites a file's text just before the grammar
 * parses it. For a language the binary lists in `contractInfo().preParse`
 * the route hands the kernel the text AS WRITTEN (`extractFileAsWritten`) and
 * the kernel applies its own port of the hook; for any other language, and
 * with a binary that lists none, the route applies the TypeScript hook and
 * hands `extractFile` the text it wrote (the hoist), as before.
 *
 * The reference is the TypeScript hook: the kernel's hook must write the same
 * text unit for unit (`debugPreParse`, each named function alone through
 * `debugPreParseStep`), and the extraction with the route on must equal
 * `CODEGRAPH_KERNEL=0` in full objects and emission order.
 *
 * Sections:
 *   1. The contract and the route: the list, the default route applying the
 *      hook in the kernel, the hoist for a language not in the list, an older
 *      contract (no list), the kill switch, CODEGRAPH_KERNEL_LANGS, a deferred
 *      and a timed-out file (the kernel never asked twice, the fallback reading
 *      the reference's text), a document and its parts, a part read one by
 *      one, a stub of the hook.
 *   2. C#: `blankCsharpPreprocessorDirectives`, one shape each.
 *   3. TypeScript and TSX: `blankFlowSyntax` with `hasFlowPragma`,
 *      `blankExportTypeStar`, `blankVarianceAnnotations`, their hints, and the
 *      re-exports read as written (`importSource`).
 *   3k. Kotlin: `blankKotlinFunInterface`, `blankKotlinQualifiedReceivers`,
 *      `joinKotlinSplitConstructors`, `rewriteNewerKotlinSyntax` and each of
 *      its three rewrites alone, one shape each, in their order.
 *   4. The hoisted call (`extractFile` given the TypeScript hook's output)
 *      against the kernel-applied call, on every fixture and text above.
 *
 * Every line-end variant is made in memory, so no checkout can normalize it
 * away. Skips when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1
 * turns that into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages, hasFlowPragma } from '../src/extraction/grammars';
import { EXTRACTORS } from '../src/extraction/languages';
import { blankCsharpPreprocessorDirectives } from '../src/extraction/languages/csharp';
import {
  blankFlowSyntax,
  blankExportTypeStar,
  blanksExportTypeStar,
  blankVarianceAnnotations,
} from '../src/extraction/languages/typescript';
import {
  blankKotlinFunInterface,
  blankKotlinQualifiedReceivers,
  joinKotlinSplitConstructors,
  rewriteNewerKotlinSyntax,
} from '../src/extraction/languages/kotlin';
import {
  getKernel,
  tryKernelExtract,
  tryKernelExtractRaw,
  takeDeferredPreParse,
  kernelDeferred,
  kernelAppliesPreParse,
  kernelRoutes,
  resetKernelForTests,
  decodeExtractBuffers,
} from '../src/extraction/kernel';
import type { KernelBuffers, KernelModule } from '../src/extraction/kernel/loader';
import { META } from '../src/extraction/kernel/layout';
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

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'kernel-parity');
/** A fixture with LF line ends, whatever the checkout wrote. */
const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8').replace(/\r\n/g, '\n');

/** A budget no test reaches by the clock. */
const BUDGET_MS = 60_000;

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

/** Every line ending CRLF / a lone CR / U+2028 before each LF; a BOM first; no final newline. */
const VARIANTS: Array<[string, (t: string) => string]> = [
  ['as written', (t) => t],
  ['CRLF', (t) => t.replace(/\n/g, '\r\n')],
  ['lone CR', (t) => t.replace(/\n/g, '\r')],
  ['U+2028 before each line feed', (t) => t.replace(/\n/g, ' \n')],
  ['a byte order mark', (t) => '﻿' + t],
  ['no final newline', (t) => t.replace(/\n$/, '')],
];

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS', 'CODEGRAPH_PARSE_TIMEOUT_MS'] as const;
let savedEnv: Record<string, string | undefined> = {};

/** The reference: the engine with the kill switch on. */
function reference(filePath: string, text: string, language: Language): ExtractionResult {
  process.env.CODEGRAPH_KERNEL = '0';
  try {
    return extractFromSource(filePath, text, language);
  } finally {
    delete process.env.CODEGRAPH_KERNEL;
  }
}

/** The TypeScript hook's output for `language`, or the text where it has none. */
function hook(language: Language, filePath: string, text: string): string {
  return EXTRACTORS[language]?.preParse?.(text, filePath) ?? text;
}

/** One call the route made: which entry point, and the text it handed over. */
interface Call {
  fn: 'extractFile' | 'extractFileAsWritten' | 'extractDocument';
  language: string;
  content: string;
}

/** The kernel's extract calls while `fn` runs, in order. */
function kernelCalls<T>(fn: () => T): { value: T; calls: Call[] } {
  const kernel = getKernel() as KernelModule;
  const extractFile = kernel.extractFile;
  const extractFileAsWritten = kernel.extractFileAsWritten!;
  const extractDocument = kernel.extractDocument!;
  const calls: Call[] = [];
  kernel.extractFile = ((...args: Parameters<KernelModule['extractFile']>) => {
    calls.push({ fn: 'extractFile', language: args[2], content: args[1] });
    return extractFile.apply(kernel, args);
  }) as KernelModule['extractFile'];
  kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) => {
    calls.push({ fn: 'extractFileAsWritten', language: args[2], content: args[1] });
    return extractFileAsWritten.apply(kernel, args);
  }) as KernelModule['extractFileAsWritten'];
  kernel.extractDocument = ((...args: Parameters<NonNullable<KernelModule['extractDocument']>>) => {
    calls.push({ fn: 'extractDocument', language: args[3], content: args[1] });
    return extractDocument.apply(kernel, args);
  }) as KernelModule['extractDocument'];
  try {
    return { value: fn(), calls };
  } finally {
    kernel.extractFile = extractFile;
    kernel.extractFileAsWritten = extractFileAsWritten;
    kernel.extractDocument = extractDocument;
  }
}

/** Runs `fn` with a binary whose contract has no `preParse` list (a binary built before the hooks). */
function withOlderContract<T>(fn: () => T): T {
  const kernel = getKernel() as KernelModule;
  const contractInfo = kernel.contractInfo;
  kernel.contractInfo = () => {
    const info = contractInfo.call(kernel);
    delete info.preParse;
    return info;
  };
  resetKernelForTests();
  try {
    expect(getKernel(), 'the patched binary loads').toBe(kernel);
    return fn();
  } finally {
    kernel.contractInfo = contractInfo;
    resetKernelForTests();
  }
}

/** The kernel's hook output for a text (the text itself for "as it is"). */
function kernelHook(language: string, filePath: string, text: string): string {
  return getKernel()!.debugPreParse!(language, filePath, text) ?? text;
}

/** One named function of the kernel's hook, parsed from its JSON. */
function step(name: string, text: string, arg = ''): unknown {
  return JSON.parse(getKernel()!.debugPreParseStep!(name, text, arg));
}

/**
 * A text read through the route with the kernel on, equal to the reference;
 * `read` asserts the kernel read it (no deferral).
 */
function assertRouteParity(filePath: string, text: string, language: Language, read: boolean): void {
  const viaKernel = tryKernelExtract(filePath, text, language);
  if (read) expect(viaKernel, `${filePath}: the kernel reads it`).not.toBeNull();
  const expected = reference(filePath, text, language);
  if (viaKernel) expectSame(`${filePath} (tryKernelExtract)`, viaKernel, expected);
  expectSame(`${filePath} (extractFromSource)`, extractFromSource(filePath, text, language), expected);
}

/** The hook's output unit for unit, the cheap test wider than "it changes", and the whole result. */
function assertHookParity(language: Language, filePath: string, text: string, label: string): void {
  const want = hook(language, filePath, text);
  expect(kernelHook(language, filePath, text), `${label}: the hook's text`).toBe(want);
  if (want !== text) expect(step('may_change', text, `${language}\n${filePath}`), `${label}: the cheap test`).toBe(true);
}

describe.skipIf(!kernelBuilt)('pre-parse hooks in the kernel', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'tsx', 'javascript', 'csharp', 'c', 'cpp', 'objc', 'arkts', 'svelte', 'razor']);
    await loadGrammarsForLanguages(['kotlin']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  // --- 1. The contract and the route -------------------------------------------

  describe('1. the contract and the route', () => {
    const TS_TEXT = 'export interface Effect<out A, in E> { run(e: E): A; }\nexport function f() { return g(); }\n';
    const CS_TEXT = 'public enum Kind\n{\n    A,\n#if DEBUG\n    B,\n#endif\n    C,\n}\n';
    const KT_TEXT = 'fun interface Reply {\n    fun reply(m: String): String\n}\nfun f(n: Int) = when (n) {\n    in 0..<9 if n > 2 -> g()\n    else -> 1\n}\n';

    it('the contract lists the languages whose hook the kernel applies', () => {
      const info = getKernel()!.contractInfo();
      expect(info.preParse).toEqual(['csharp', 'typescript', 'tsx', 'kotlin']);
      for (const language of ['csharp', 'typescript', 'tsx', 'kotlin']) expect(kernelAppliesPreParse(language), language).toBe(true);
      // JavaScript (the next hook), ArkTS (TypeScript's hook, under its own id), C (a hook not ported) and a language with none.
      for (const language of ['javascript', 'jsx', 'arkts', 'c', 'cpp', 'php', 'pascal', 'java']) {
        expect(kernelAppliesPreParse(language), language).toBe(false);
      }
    });

    it('the default route hands the kernel the source as written for a listed language', () => {
      for (const [language, filePath, text] of [
        ['typescript', 'src/a.ts', TS_TEXT],
        ['tsx', 'src/a.tsx', TS_TEXT],
        ['csharp', 'src/A.cs', CS_TEXT],
        ['kotlin', 'src/A.kt', KT_TEXT],
      ] as const) {
        expect(hook(language, filePath, text), `${language}: the hook changes the text`).not.toBe(text);
        const direct = kernelCalls(() => tryKernelExtract(filePath, text, language));
        expect(direct.calls, language).toEqual([{ fn: 'extractFileAsWritten', language, content: text }]);
        expectSame(`${language} (tryKernelExtract)`, direct.value!, reference(filePath, text, language));
        const raw = kernelCalls(() => tryKernelExtractRaw(filePath, text, language));
        expect(raw.calls, `${language} raw`).toEqual([{ fn: 'extractFileAsWritten', language, content: text }]);
        const decoded = decodeExtractBuffers(raw.value!.buffers as KernelBuffers, filePath, language);
        expectSame(`${language} (tryKernelExtractRaw)`, decoded, reference(filePath, text, language));
      }
    });

    it('a language not in the list is hoisted: the route hands extractFile the TypeScript hook\'s output', () => {
      for (const [language, filePath, text] of [
        ['c', 'src/torture.c', fixture('torture.c')],
        ['arkts', 'src/a.ets', 'export interface Effect<out A, in E> { run(e: E): A; }\n'],
      ] as const) {
        const pre = hook(language, filePath, text);
        expect(pre, `${language}: the hook changes the text`).not.toBe(text);
        const direct = kernelCalls(() => tryKernelExtract(filePath, text, language));
        expect(direct.calls.map((c) => c.fn), language).toEqual(['extractFile']);
        expect(direct.calls[0]!.content === pre, `${language}: the hoisted text`).toBe(true);
      }
    });

    it('a binary whose contract has no list hoists every language, and restores re-exports on the decoded path', () => {
      const barrel = 'export type * from "./types.js";\nexport { a } from "./a.js";\n';
      withOlderContract(() => {
        for (const language of ['csharp', 'typescript', 'tsx', 'kotlin']) expect(kernelAppliesPreParse(language), language).toBe(false);
        for (const [language, filePath, text] of [
          ['typescript', 'src/a.ts', TS_TEXT],
          ['csharp', 'src/A.cs', CS_TEXT],
          ['kotlin', 'src/A.kt', KT_TEXT],
        ] as const) {
          const direct = kernelCalls(() => tryKernelExtract(filePath, text, language));
          expect(direct.calls, language).toEqual([{ fn: 'extractFile', language, content: hook(language, filePath, text) }]);
          expectSame(`${language} hoisted`, direct.value!, reference(filePath, text, language));
        }
        // The fast path steps aside for a file whose re-exports keep their statements as written.
        expect(tryKernelExtractRaw('src/index.ts', barrel, 'typescript')).toBeNull();
        const restored = tryKernelExtract('src/index.ts', barrel, 'typescript')!;
        expect(restored.nodes.filter((n) => n.kind === 'import').map((n) => n.signature)).toEqual([
          'export type * from "./types.js";',
          'export { a } from "./a.js";',
        ]);
        expectSame('barrel hoisted', restored, reference('src/index.ts', barrel, 'typescript'));
      });
      // The real contract again: the fast path takes the barrel.
      expect(kernelAppliesPreParse('typescript')).toBe(true);
      expect(tryKernelExtractRaw('src/index.ts', barrel, 'typescript')).not.toBeNull();
    });

    it('the kill switch and CODEGRAPH_KERNEL_LANGS', () => {
      for (const langs of [undefined, 'all']) {
        process.env.CODEGRAPH_KERNEL = '0';
        if (langs) process.env.CODEGRAPH_KERNEL_LANGS = langs;
        for (const language of ['csharp', 'typescript', 'tsx', 'kotlin'] as const) {
          expect(kernelAppliesPreParse(language), language).toBe(false);
          const direct = kernelCalls(() => tryKernelExtract('src/a.ts', TS_TEXT, language));
          expect(direct.value).toBeNull();
          expect(direct.calls).toEqual([]);
        }
        delete process.env.CODEGRAPH_KERNEL;
        delete process.env.CODEGRAPH_KERNEL_LANGS;
      }
      process.env.CODEGRAPH_KERNEL_LANGS = 'java';
      expect(kernelRoutes('typescript')).toBe(false);
      const off = kernelCalls(() => tryKernelExtract('src/a.ts', TS_TEXT, 'typescript'));
      expect(off.value).toBeNull();
      expect(off.calls).toEqual([]);
      process.env.CODEGRAPH_KERNEL_LANGS = 'typescript';
      const on = kernelCalls(() => tryKernelExtract('src/a.ts', TS_TEXT, 'typescript'));
      expect(on.calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
      expect(kernelCalls(() => tryKernelExtract('src/A.cs', CS_TEXT, 'csharp')).calls).toEqual([]);
      expect(kernelCalls(() => tryKernelExtract('src/A.kt', KT_TEXT, 'kotlin')).calls).toEqual([]);
      process.env.CODEGRAPH_KERNEL_LANGS = 'kotlin';
      const kt = kernelCalls(() => tryKernelExtract('src/A.kt', KT_TEXT, 'kotlin'));
      expect(kt.calls).toEqual([{ fn: 'extractFileAsWritten', language: 'kotlin', content: KT_TEXT }]);
      expectSame('kotlin by name', kt.value!, reference('src/A.kt', KT_TEXT, 'kotlin'));
    });

    it('a deferred file: the kernel is asked once, and the fallback applies the hook itself', () => {
      // A parse error and a character outside ASCII: TypeScript and C# are on policy Ascii.
      for (const [language, filePath, text] of [
        ['typescript', 'src/defer.ts', 'export interface E<out A> { é: A; }\nlet x = ;\n'],
        ['tsx', 'src/defer.tsx', 'export type * from "./é";\nlet x = ;\n'],
        ['csharp', 'src/Defer.cs', '#if X\nclass É { void M( }\n#endif\n'],
        ['kotlin', 'src/Defer.kt', 'fun interface É {\n    fun f(x: A.B.() -> Unit)\n}\nfun g( {\n'],
      ] as const) {
        for (const entry of ['tryKernelExtract', 'tryKernelExtractRaw'] as const) {
          const file = `${entry}/${filePath}`;
          const first = kernelCalls(() => (entry === 'tryKernelExtract' ? tryKernelExtract : tryKernelExtractRaw)(file, text, language));
          expect(first.value, `${language} ${entry}: deferred`).toBeNull();
          expect(first.calls.map((c) => c.fn), `${language} ${entry}`).toEqual(['extractFileAsWritten']);
          expect(kernelDeferred(file, text, language), `${language}: remembered`).toBe(true);
          // No hoisted text: the fallback applies the hook on the source, as TreeSitterExtractor does.
          expect(takeDeferredPreParse(file, text, language), `${language}: no hoisted text`).toBeNull();
          expect(kernelCalls(() => tryKernelExtract(file, text, language)).calls, `${language}: not asked again`).toEqual([]);
          expect(kernelCalls(() => tryKernelExtractRaw(file, text, language)).calls, `${language}: not asked again (raw)`).toEqual([]);
          const routed = kernelCalls(() => extractFromSource(file, text, language));
          expect(routed.calls, `${language}: the fallback`).toEqual([]);
          expectSame(`${language} ${entry} fallback`, routed.value, reference(file, text, language));
        }
      }
    });

    it('a timed-out file: its result is the timeout, and the kernel is not asked again', () => {
      const kernel = getKernel() as KernelModule;
      const big = 'export function f<in T>() { return g(1, 2, 3); }\n'.repeat(20_000);
      expect(() => kernel.extractFileAsWritten!('src/big.ts', big, 'typescript', 0)).toThrow(/^timeout:/);
      // Through the route: the kernel's own call with a budget of 0.
      const own = kernel.extractFileAsWritten!;
      kernel.extractFileAsWritten = ((p: string, c: string, l: string) => own.call(kernel, p, c, l, 0)) as KernelModule['extractFileAsWritten'];
      try {
        const first = tryKernelExtract('src/big.ts', big, 'typescript');
        expect(first!.errors.map((e) => e.code)).toEqual(['parse_error']);
        expect(first!.errors[0]!.message).toMatch(/Parse timed out after|ran past its/);
        const again = kernelCalls(() => tryKernelExtract('src/big.ts', big, 'typescript'));
        expect(again.calls).toEqual([]);
        expect(JSON.stringify(again.value!.errors)).toBe(JSON.stringify(first!.errors));
        expect(kernelCalls(() => tryKernelExtractRaw('src/big.ts', big, 'typescript')).value).toBeNull();
      } finally {
        kernel.extractFileAsWritten = own;
      }
    });

    it('a document takes its parts\' hooks inside the kernel, with any contract', () => {
      const svelte = '<script lang="ts">\n  export type * from "./x";\n  export interface E<out A> { a: A }\n  f();\n</script>\n<p>{g()}</p>\n';
      const razor = '@code {\n#if DEBUG\n    void M() { N(); }\n#endif\n}\n<script lang="ts">\n  type F<in T> = (x: T) => void;\n</script>\n';
      const check = (): void => {
        for (const [language, filePath, text] of [
          ['svelte', 'src/A.svelte', svelte],
          ['razor', 'Pages/A.razor', razor],
        ] as const) {
          const routed = kernelCalls(() => tryKernelExtract(filePath, text, language));
          expect(routed.calls.map((c) => c.fn), language).toEqual(['extractDocument']);
          expect(routed.calls[0]!.content === text, `${language}: the document as written`).toBe(true);
          expect(routed.value, `${language}: read`).not.toBeNull();
          expectSame(language, routed.value!, reference(filePath, text, language));
        }
      };
      check();
      withOlderContract(check);
    });

    it('a part read one by one (the Objective-C++ extractor\'s extractWithGrammar) is hoisted as before', () => {
      const text = fixture('torture-objcpp.mm');
      const routed = kernelCalls(() => extractFromSource('src/torture-objcpp.mm', text, 'objc'));
      expect(routed.calls.length).toBeGreaterThan(0);
      expect(routed.calls.every((c) => c.fn === 'extractFile'), 'no part of a .mm is a listed language').toBe(true);
      for (const c of routed.calls) expect(c.language === 'cpp' || c.language === 'objc', c.language).toBe(true);
      expectSame('objcpp', routed.value, reference('src/torture-objcpp.mm', text, 'objc'));
    });

    it('a stub of TypeScript\'s hook reaches the reference and the hoist, not the kernel\'s own hook', () => {
      const extractor = EXTRACTORS.typescript!;
      const own = extractor.preParse!;
      const text = 'export function Alpha<in T>() { return beta(); }\n';
      extractor.preParse = (source: string) => source.replace('Alpha', 'Omega');
      try {
        const viaKernel = tryKernelExtract('src/stub.ts', text, 'typescript')!;
        expect(viaKernel.nodes.map((n) => n.name)).toContain('Alpha');
        expect(reference('src/stub.ts', text, 'typescript').nodes.map((n) => n.name)).toContain('Omega');
        // With an older contract the route hoists the stub's output.
        withOlderContract(() => {
          expect(tryKernelExtract('src/stub2.ts', text, 'typescript')!.nodes.map((n) => n.name)).toContain('Omega');
        });
      } finally {
        extractor.preParse = own;
      }
      expectSame('stub removed', tryKernelExtract('src/stub3.ts', text, 'typescript')!, reference('src/stub3.ts', text, 'typescript'));
    });

    it('a language the kernel has no hook for is refused by extractFileAsWritten, not guessed', () => {
      const kernel = getKernel() as KernelModule;
      for (const language of ['javascript', 'c', 'java']) {
        expect(() => kernel.extractFileAsWritten!('src/a.x', 'let a = 1;\n', language, BUDGET_MS), language).toThrow(/applies no pre-parse hook/);
        expect(() => kernel.debugPreParse!(language, 'src/a.x', 'let a = 1;\n'), language).toThrow(/applies no pre-parse hook/);
      }
    });
  });

  // --- 2. C# --------------------------------------------------------------------

  describe('2. C#', () => {
    const SHAPES: Array<[string, string]> = [
      ['each directive', '#if A\nclass A {}\n#elif B\nclass B {}\n#else\nclass C {}\n#endif\n'],
      ['#if in an enum', 'enum E\n{\n    A,\n#if DEBUG\n    B,\n#endif\n    C,\n}\n'],
      ['indented', 'class A\n{\n    #if X\n    void M() { N(); }\n    #endif\n}\n'],
      ['after a tab', 'class A\n{\n\t#if X\n\tvoid M() { N(); }\n\t# endif\n}\n'],
      ['#ifdef, #elseif, #endregion and #region are left', '#region R\n#ifdef X\nclass A { }\n#elseif Y\n#endregion\n#pragma warning disable\n'],
      ['a directive in a string', 'class A { string s = "\n#if X"; string v = @"\n#endif\n"; }\n'],
      ['a directive in a comment', '/*\n#if X\n*/\nclass A { } // #endif\n'],
      ['a directive after code on its line', 'class A { } #if X\nclass B { }\n'],
      ['a keyword run on', '#ifX\n#if_X\n#endif2\nclass A { }\n#if(X)\n#endif\n'],
      ['a non-breaking space before #', ' #if X\nclass A { }\n'],
      ['a directive and a pair on its line', '#if X // 😀 é\nclass 𝒳 { void M() { N(); } }\n#endif 😀\n'],
      ['a directive at the end, no newline', 'class A { }\n#endif'],
      ['empty', ''],
      ['only a #', '#'],
    ];

    for (const [name, text] of SHAPES) {
      it(`${name}: the hook's text and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          assertHookParity('csharp', 'src/A.cs', t, label);
          expect(step('blank_csharp_preprocessor_directives', t), label).toBe(blankCsharpPreprocessorDirectives(t));
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/A.cs`, t, 'csharp', /^[\x00-\x7f]*$/.test(t));
        }
      });
    }

    for (const name of ['preparse-directives.cs', 'Torture.cs', 'TortureFileScoped.cs', 'TortureTopLevel.cs', 'broken-shapes.cs', 'broken-wide.cs']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('csharp', `src/${name}`, t, `${name}, ${variant}`);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'csharp', false);
        }
      });
    }

    it('the directives fixture is read by the kernel and blanks every conditional', () => {
      const text = fixture('preparse-directives.cs');
      const pre = hook('csharp', 'src/x.cs', text);
      expect(pre).not.toBe(text);
      expect(kernelHook('csharp', 'src/x.cs', text)).toBe(pre);
      expect(tryKernelExtract('src/preparse-directives.cs', text, 'csharp')).not.toBeNull();
    });
  });

  // --- 3. TypeScript and TSX ------------------------------------------------------

  describe('3. TypeScript and TSX', () => {
    /** [name, path, language, text]: a `.js` path with the pragma is Flow (detectLanguage gives it tsx). */
    const FLOW = '// @flow\n';
    const SHAPES: Array<[string, string, Language, string]> = [
      // blankFlowSyntax and hasFlowPragma
      ['Flow: every rewrite', 'src/a.js', 'tsx', `${FLOW}import typeof X from './x';\nexport opaque type T = string;\ntype E = {| a: ?string, b: Array<?T> |};\ntype I = { a: number, ... };\nexport function f(x: ?T): ?T { return g({ ...x }); }\n`],
      ['Flow: under a .jsx, .mjs and .cjs path', 'src/a.mjs', 'tsx', `${FLOW}type E = {| a: ?string |};\nexport function f() { return g(); }\n`],
      ['Flow: the path of a TypeScript file is no Flow path', 'src/a.ts', 'typescript', `${FLOW}const a = { ...b };\nlet c: ?string;\n`],
      ['Flow: a #! line', 'src/a.js', 'tsx', `#!/usr/bin/env node\n${FLOW}type E = {| a: ?string |};\n`],
      ['Flow: a #! line holds the pragma', 'src/a.js', 'tsx', '#!/usr/bin/env node // @flow\ntype E = {| a: ?string |};\n'],
      ['Flow: @noflow', 'src/a.js', 'tsx', '// @flow\n// @noflow\ntype E = {| a: ?string |};\n'],
      ['Flow: the pragma in a block comment after a line comment', 'src/a.js', 'tsx', '// header\n/**\n * @flow strict-local\n */\ntype E = {| a: ?string |};\n'],
      ['Flow: the pragma after code', 'src/a.js', 'tsx', 'const a = 1; // @flow\ntype E = {| a: ?string |};\n'],
      ['Flow: @flowtype is no pragma', 'src/a.js', 'tsx', '// @flowtype\ntype E = {| a: ?string |};\n'],
      ['Flow: the pragma past 4,096 units', 'src/a.js', 'tsx', `/*${' '.repeat(4096)}*/\n${FLOW}type E = {| a: ?string |};\n`],
      ['Flow: the pragma cut by the 4,096 limit', 'src/a.js', 'tsx', `//${' '.repeat(4096 - 2 - 5)}@flowx\ntype E = {| a: ?string |};\n`],
      ['Flow: a pair cut by the 4,096 limit', 'src/a.js', 'tsx', `//${' '.repeat(4096 - 2 - 6)}@flow😀\ntype E = {| a: ?string |};\n`],
      ['Flow: import typeof over lines and wide spaces', 'src/a.js', 'tsx', `${FLOW}import\n 　typeof X from './x';\nimport typeofX from './y';\n`],
      ['Flow: syntax in strings and comments', 'src/a.js', 'tsx', `${FLOW}const s = '{| a |} ...}';\n// x: ?y\nconst t = \`\${a}: ?b\`;\n`],
      // blankExportTypeStar
      ['export type * at each statement start', 'src/a.ts', 'typescript', 'export type * from "./a";\nx;export type * from "./b";\n{export type * as n from "./c"}\n}  export type*from"./d"\n/* c */export type * from "./e";\n'],
      ['export type * not at a statement start', 'src/a.ts', 'typescript', 'x export type * from "./a";\nconst s = "export type * from \'./b\'";\n// export type * from "./c";\n'],
      ['export type * with as, and fromx', 'src/a.ts', 'typescript', 'export type * as ns from "./a";\nexport type * fromx;\nexport type * as\n'],
      ['export type * after a CR, U+2028 and U+2029', 'src/a.ts', 'typescript', 'a\rexport type * from "./a"; export type * from "./b"; export type * from "./c";\n'],
      ['export type * after U+0085 and a BOM', 'src/a.ts', 'typescript', 'a\u0085export type * from "./a";\n﻿export type * from "./b";\n'],
      ['export type * with wide spaces', 'src/a.ts', 'typescript', 'export type　* from "./a";\n'],
      // blankVarianceAnnotations
      ['variance in every declaration head', 'src/a.ts', 'typescript', 'interface I<out A> {}\nclass C<in T> {}\ntype S<in T> = T;\nfunction f<out T>() {}\nfunction* g<in T>() {}\nexport default class D<in out T> {}\nexport declare abstract class E<in T> {}\nasync function h<out T>() {}\n'],
      ['variance: <in out>, const, and the last word is the name', 'src/a.ts', 'typescript', 'type A<in out> = 1;\ntype B<const in T> = T;\ntype C<out in extends T> = 1;\ntype D<in extends T> = 1;\n'],
      ['variance: a constraint with brackets and strings', 'src/a.ts', 'typescript', 'interface I<T extends Record<string, (x: [a, b]) => {}>, in U, V = "a>,b", out W> {}\n'],
      ['variance: a comment inside the list', 'src/a.ts', 'typescript', 'type F<in /* c */ T, out U> = 1;\ntype G<in T, // d\n out U> = 1;\n'],
      ['variance: a list past 8,000 units', 'src/a.ts', 'typescript', `type X<${'A, '.repeat(3000)}in T> = 1;\ntype Y<${'A,'.repeat(3990)}in T, in U> = 1;\n`],
      ['variance: prose that looks like a list', 'src/a.ts', 'typescript', '// a list (a, in turn, out of reach)\nconst s = "class A<in T>";\nf(a, in b);\nfor (const k in o) { x < in_y; }\n'],
      ['variance: a stray closer, a ; and an arrow', 'src/a.ts', 'typescript', 'type X<T) in U> = 1;\ntype Y<T; in U> = 1;\ntype Z<T = () => 1, in U> = 1;\ntype W<A>=<in B>() => B;\n'],
      ['variance and export type * in a TSX file', 'src/a.tsx', 'tsx', 'export type * from "./a";\nexport function C<out T>() { return <div class="in out">{f()}</div>; }\n'],
      ['nothing to rewrite', 'src/a.ts', 'typescript', 'export function f(a: number) { return g(a); }\n'],
      ['empty', 'src/a.ts', 'typescript', ''],
    ];

    for (const [name, filePath, language, text] of SHAPES) {
      it(`${name}: each rewrite and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          assertHookParity(language, filePath, t, label);
          // Each named function alone, on the text each gets in the composition.
          const flowed = blankFlowSyntax(t, filePath);
          expect(step('has_flow_pragma', t), `${label}: hasFlowPragma`).toBe(hasFlowPragma(t));
          expect(step('blank_flow_syntax', t, filePath), `${label}: blankFlowSyntax`).toBe(flowed);
          expect(step('blank_export_type_star', flowed), `${label}: blankExportTypeStar`).toBe(blankExportTypeStar(flowed));
          expect(step('blanks_export_type_star', t), `${label}: blanksExportTypeStar`).toBe(blanksExportTypeStar(t));
          const starred = blankExportTypeStar(flowed);
          expect(step('blank_variance_annotations', starred), `${label}: blankVarianceAnnotations`).toBe(blankVarianceAnnotations(starred));
          for (const s of [t, flowed]) {
            expect(step('export_type_star_hint', s), `${label}: EXPORT_TYPE_STAR_HINT`).toBe(/export\s+type\s*\*/.test(s));
            expect(step('export_type_star_hint_bytes', s), `${label}: EXPORT_TYPE_STAR_HINT on bytes`).toBe(/export\s+type\s*\*/.test(s));
            expect(step('variance_hint', s), `${label}: VARIANCE_HINT`).toBe(/[<,]\s*(?:const\s+)?(?:in|out)\s+[A-Za-z_$]/.test(s));
            expect(step('variance_hint_bytes', s), `${label}: VARIANCE_HINT on bytes`).toBe(/[<,]\s*(?:const\s+)?(?:in|out)\s+[A-Za-z_$]/.test(s));
          }
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${path.basename(filePath)}`, t, language, false);
        }
      });
    }

    for (const [name, language] of [
      ['preparse-rewrites.ts', 'typescript'],
      ['preparse-flow.js', 'tsx'],
      ['broken-shapes.ts', 'typescript'],
      ['broken-wide.ts', 'typescript'],
      ['broken-shapes.tsx', 'tsx'],
      ['torture.tsx', 'tsx'],
    ] as const) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity(language, `src/${name}`, t, `${name}, ${variant}`);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, language, false);
        }
      });
    }

    it('the rewrite fixtures change under the hook and are read by the kernel', () => {
      for (const [name, language] of [['preparse-rewrites.ts', 'typescript'], ['preparse-flow.js', 'tsx']] as const) {
        const text = fixture(name);
        expect(hook(language, `src/${name}`, text), name).not.toBe(text);
        expect(tryKernelExtract(`src/${name}`, text, language), name).not.toBeNull();
      }
    });

    describe('re-exports read as written (importSource)', () => {
      const signatures = (r: ExtractionResult): Array<[string, string | undefined]> =>
        r.nodes.filter((n) => n.kind === 'import').map((n) => [n.name, n.signature]);

      it('a file whose hook blanks `export type *`: each re-export\'s statement and module as written', () => {
        const text = 'export type * from "./a";\nexport { b } from "./b";\nexport * as c from "./c";\nimport d from "./d";\n';
        const r = tryKernelExtract('src/x.ts', text, 'typescript')!;
        expect(signatures(r)).toEqual([
          ['./a', 'export type * from "./a";'],
          ['./b', 'export { b } from "./b";'],
          ['./c', 'export * as c from "./c";'],
          ['./d', 'import d from "./d";'],
        ]);
        expectSame('as written', r, reference('src/x.ts', text, 'typescript'));
      });

      it('a Flow file with `export type *`: the module name as written too, where Flow blanked inside it', () => {
        const text = '// @flow\nexport type * from "./a{|b";\nexport * from "./c...,";\nimport typeof X from "./d{|e";\n';
        const r = tryKernelExtract('src/x.js', text, 'tsx')!;
        // The re-exports read the text as written (module, id and the `imports` reference), the import the blanked text.
        expect(signatures(r)).toEqual([
          ['./a{|b', 'export type * from "./a{|b";'],
          ['./c...,', 'export * from "./c...,";'],
          ['./d{ e', 'import        X from "./d{ e";'],
        ]);
        expectSame('flow as written', r, reference('src/x.js', text, 'tsx'));
      });

      it('a line feed blanked by `import\\s+typeof` before a re-export read as written', () => {
        const text = '// @flow\nimport\ntypeof X from "./x";\nexport type * from "./a";\nexport { y } from "./y{|";\n';
        const r = tryKernelExtract('src/x.js', text, 'tsx')!;
        expect(signatures(r)).toEqual([
          ['./x', 'import        X from "./x";'],
          ['./a', 'export type * from "./a";'],
          ['./y{|', 'export { y } from "./y{|";'],
        ]);
        expectSame('rows moved', r, reference('src/x.js', text, 'tsx'));
      });

      it('a file whose hook changes the text but blanks no `export type *`: re-exports read the text the hook wrote', () => {
        // Variance alone, and Flow alone: the verdict is false.
        const variance = 'export { a } from "./a";\nclass C<in T> {}\n';
        expect(signatures(tryKernelExtract('src/v.ts', variance, 'typescript')!)).toEqual([['./a', 'export { a } from "./a";']]);
        expectSame('variance', tryKernelExtract('src/v.ts', variance, 'typescript')!, reference('src/v.ts', variance, 'typescript'));
        const flow = '// @flow\nexport { a } from "./a{|b";\n';
        expect(signatures(tryKernelExtract('src/f.js', flow, 'tsx')!)).toEqual([['./a{ b', 'export { a } from "./a{ b";']]);
        expectSame('flow', tryKernelExtract('src/f.js', flow, 'tsx')!, reference('src/f.js', flow, 'tsx'));
      });

      it('`export opaque type *`: blanked by Flow then by `export type *`, but the text as written blanks none', () => {
        const text = '// @flow\nexport opaque type * from "./a{|";\n';
        expect(blanksExportTypeStar(text)).toBe(false);
        expect(hook('tsx', 'src/o.js', text)).toBe('// @flow\nexport             * from "./a{ ";\n');
        const r = tryKernelExtract('src/o.js', text, 'tsx')!;
        expect(signatures(r)).toEqual([['./a{ ', 'export             * from "./a{ ";']]);
        expectSame('opaque', r, reference('src/o.js', text, 'tsx'));
      });

      it('a statement start the as-written text has and the Flow output does not create', () => {
        // `{|export type *`: the Flow blank makes a statement start the text as written lacks.
        const text = '// @flow\nconst a = {|export type * from "./a"|};\n';
        expect(blanksExportTypeStar(text)).toBe(false);
        expectSame('flow start', extractFromSource('src/s.js', text, 'tsx'), reference('src/s.js', text, 'tsx'));
      });
    });
  });

  // --- 3k. Kotlin -------------------------------------------------------------------

  describe('3k. Kotlin', () => {
    // Copies of the two patterns kotlin.ts does not export, for the three
    // rewrites of `rewriteNewerKotlinSyntax` alone; the first test holds the
    // copies to the source and their composition to the reference function.
    const WHEN_GUARD_SOURCE = String.raw`/^([ \t]*!?(?:is|in)[ \t]+(?:(?!->)[^\n])*?[\w>?)\]'"])([ \t]+)if(?=[ \t(])/gm`;
    const NULLABLE_RECEIVER_FN_SOURCE = String.raw`/([\w>])\?\.\(\)(?=\s*->)/g`;
    const OPEN_RANGE_SOURCE = String.raw`out.replace(/\.\.</g, '.. ')`;
    const WHEN_GUARD = /^([ \t]*!?(?:is|in)[ \t]+(?:(?!->)[^\n])*?[\w>?)\]'"])([ \t]+)if(?=[ \t(])/gm;
    const NULLABLE_RECEIVER_FN = /([\w>])\?\.\(\)(?=\s*->)/g;
    const whenGuards = (s: string): string =>
      s.includes(' if') ? s.replace(WHEN_GUARD, (_m, cond: string, gap: string) => `${cond},${' '.repeat(gap.length + 1)}`) : s;
    const openRanges = (s: string): string => (s.includes('..<') ? s.replace(/\.\.</g, '.. ') : s);
    const nullableReceivers = (s: string): string => (s.includes('?.()') ? s.replace(NULLABLE_RECEIVER_FN, '$1.( )') : s);

    /** Each named function alone, on the text it gets in the composition and on the text as written. */
    function assertKotlinSteps(t: string, label: string): void {
      const funs = blankKotlinFunInterface(t);
      const receivers = blankKotlinQualifiedReceivers(funs);
      const ctors = joinKotlinSplitConstructors(receivers);
      const guards = whenGuards(ctors);
      const ranges = openRanges(guards);
      const steps: Array<[string, string, string]> = [
        ['blank_kotlin_fun_interface', t, funs],
        ['blank_kotlin_qualified_receivers', funs, receivers],
        ['join_kotlin_split_constructors', receivers, ctors],
        ['rewrite_newer_kotlin_syntax', ctors, rewriteNewerKotlinSyntax(ctors)],
        ['rewrite_kotlin_when_guards', ctors, guards],
        ['rewrite_kotlin_open_ranges', guards, ranges],
        ['rewrite_kotlin_nullable_receivers', ranges, nullableReceivers(ranges)],
        ['blank_kotlin_qualified_receivers', t, blankKotlinQualifiedReceivers(t)],
        ['join_kotlin_split_constructors', t, joinKotlinSplitConstructors(t)],
        ['rewrite_newer_kotlin_syntax', t, rewriteNewerKotlinSyntax(t)],
        ['rewrite_kotlin_when_guards', t, whenGuards(t)],
        ['rewrite_kotlin_nullable_receivers', t, nullableReceivers(t)],
      ];
      for (const [name, input, want] of steps) expect(step(name, input), `${label}: ${name}`).toBe(want);
      expect(rewriteNewerKotlinSyntax(ctors), `${label}: the composition`).toBe(hook('kotlin', 'src/A.kt', t));
      // The kernel reads an all-ASCII text as its bytes (debugPreParse); read as units it writes the same.
      expect(step('kotlin_units', t), `${label}: the hook read as units`).toBe(hook('kotlin', 'src/A.kt', t));
    }

    it('the copies of the patterns are the reference\'s', () => {
      const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'languages', 'kotlin.ts'), 'utf8');
      expect(source).toContain(`const WHEN_GUARD = ${WHEN_GUARD_SOURCE};`);
      expect(source).toContain(`const NULLABLE_RECEIVER_FN = ${NULLABLE_RECEIVER_FN_SOURCE};`);
      expect(source).toContain(OPEN_RANGE_SOURCE);
      expect(String(WHEN_GUARD)).toBe(WHEN_GUARD_SOURCE);
      expect(String(NULLABLE_RECEIVER_FN)).toBe(NULLABLE_RECEIVER_FN_SOURCE);
      for (const t of ['is A if (b) -> 1..<2\nval f: T?.() -> U\n', 'in a..<b if c ->', 'x?.() -> 1..<2', '']) {
        expect(nullableReceivers(openRanges(whenGuards(t))), JSON.stringify(t)).toBe(rewriteNewerKotlinSyntax(t));
      }
    });

    const SHAPES: Array<[string, string]> = [
      // blankKotlinFunInterface
      ['fun interface at each line start', 'fun interface A { fun f() }\n  public expect fun interface B\r\nactual\tfun  interface C\nx fun interface D\nfunInterface E\npublicfun interface F\n'],
      ['fun interface after U+2028, U+0085, a no-break space', ' fun interface A\n\u0085fun interface B\n fun interface C\n'],
      ['fun interface: the boundary after interface', 'fun interface_A\nfun interface$A\nfun interface1\nfun interfaceé\nfun\ninterface\n'],
      // blankKotlinQualifiedReceivers
      ['qualified receivers', 'fun f(a: A.B.() -> Unit, b: x.y.z.(Int) -> Unit, c: a.B<C>.D.() -> U, d: A<B.C>.D.() -> U) = 1\n'],
      ['qualified receivers: failed starts and where the scan goes on', 'A.B.().C.()\nx.1y.z.()\nA.B<x.y.(\nA.B<C>D.E.()\nA<\r>.B.()\né.A.B.(\na.b.c.d\nA.B<C<D>>.E.()\n'],
      ['a qualifier blank that makes a ` if`', 'is X\tif (y) -> 1\nA.iff.(z)\n'],
      // joinKotlinSplitConstructors
      ['a split constructor', 'class A\ninternal constructor(x: Int) : B {\n    fun f() = g()\n}\n'],
      ['split constructors: type parameters, comments, annotations', 'class A<T<U>, V>\n// c\n  // d\n@Inject @Named("x\n)") private constructor (t: T)\nclass B\n<T>\nconstructor(\nclass C<T> x\nconstructor(\n'],
      ['split constructors that do not match', 'subclass A\nconstructor(\nclass A\npublicconstructor(\nclass A\nconstructorX(\nclass A\n\nconstructor(\nclass A<{T}>\nconstructor(\nclass A\n@a(()) constructor(\n'],
      ['a class inside comment lines', 'class A\n// class B\n// class C\nconstructor(x: Int)\n'],
      ['type parameters with a lone brace', 'class A<{T>\nconstructor(\nclass B<T}>\nconstructor(\nclass C<T<{U>>\nconstructor(\nclass D<T<U}>>\nconstructor(\nclass E<T<U>>\nconstructor(x: Int)\n'],
      ['type arguments over a line end', 'val f: A<\n>.B.() -> Unit\nval g: A<B\r>.C.D.() -> Unit\n'],
      // rewriteNewerKotlinSyntax
      ['when guards', 'fun f(x: Any) = when (x) {\n    is A if (a) -> 1\n    !in b..c if d -> 2\n    is X -> if (y) 3 else 4\n    is X  if y -> if (z) 5 else 6\n    is A? if (b) -> 7\n    else -> 8\n}\n'],
      ['when guards across a lone CR', 'is A\ris B if (x) ->\ris C if (y) ->\n'],
      ['when guards that do not match', 'is A ifx\nis A, if (\nis A->B if (\nisX if (\nx is X if (\nis X  if (\nis a -if (\nis X\tif\tb\n'],
      ['open ranges everywhere', 'val r = 1..<n\nval s = "a..<b" // ..<\nval t = ...<\n'],
      ['nullable receivers', 'val f: T?.() -> U\nval g: Op<B>?.()->Op<B>\nval h: T?.()\n -> U\nval i: a?.()?.() -> x\nval j: T?.()\u0085->\n'],
      // The whole hook
      ['a pair beside every rewrite', '😀fun interface😀 A\nA<😀>.B.()😀\nclass A😀\n@a(😀) constructor😀(\nis 😀X if (😀)\n😀..<😀\n😀T?.()😀 ->\n'],
      ['nothing to rewrite', 'class A {\n    fun f() = g()\n}\n'],
      ['empty', ''],
    ];

    for (const [name, text] of SHAPES) {
      it(`${name}: each rewrite and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          assertHookParity('kotlin', 'src/A.kt', t, label);
          assertKotlinSteps(t, label);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/A.kt`, t, 'kotlin', /^[\x00-\x7f]*$/.test(t));
        }
      });
    }

    for (const name of ['preparse-kotlin.kt', 'broken-funinterface.kt', 'broken-shapes.kt', 'broken-wide.kt', 'torture.kt', 'TortureScript.kts']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          assertHookParity('kotlin', `src/${name}`, t, label);
          assertKotlinSteps(t, label);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'kotlin', false);
        }
      });
    }

    it('the rewrite fixture is changed by every rewrite and read by the kernel', () => {
      const text = fixture('preparse-kotlin.kt');
      const funs = blankKotlinFunInterface(text);
      const receivers = blankKotlinQualifiedReceivers(funs);
      const ctors = joinKotlinSplitConstructors(receivers);
      expect(funs).not.toBe(text);
      expect(receivers).not.toBe(funs);
      expect(ctors).not.toBe(receivers);
      expect(whenGuards(ctors)).not.toBe(ctors);
      expect(openRanges(ctors)).not.toBe(ctors);
      expect(nullableReceivers(ctors)).not.toBe(ctors);
      expect(kernelHook('kotlin', 'src/preparse-kotlin.kt', text)).toBe(hook('kotlin', 'src/preparse-kotlin.kt', text));
      expect(tryKernelExtract('src/preparse-kotlin.kt', text, 'kotlin')).not.toBeNull();
    });
  });

  // --- 4. The hoisted call against the kernel-applied call ------------------------

  describe('4. the hoisted call against the kernel-applied call', () => {
    /** The five buffers byte for byte, but the meta's wall-clock duration. */
    function sameBuffers(label: string, a: KernelBuffers, b: KernelBuffers): void {
      const meta = (m: Buffer) => Buffer.concat([m.subarray(0, META.durationMs), m.subarray(META.durationMs + 8)]);
      expect(meta(a.meta).equals(meta(b.meta)), `${label}: meta`).toBe(true);
      for (const k of ['nodes', 'edges', 'refs', 'arena'] as const) expect(a[k].equals(b[k]), `${label}: ${k}`).toBe(true);
    }

    const TEXTS: Array<[string, Language, string]> = [
      ['src/preparse-directives.cs', 'csharp', fixture('preparse-directives.cs')],
      ['src/Torture.cs', 'csharp', fixture('Torture.cs')],
      ['src/broken-shapes.cs', 'csharp', fixture('broken-shapes.cs')],
      ['src/preparse-rewrites.ts', 'typescript', fixture('preparse-rewrites.ts')],
      ['src/preparse-flow.js', 'tsx', fixture('preparse-flow.js')],
      ['src/broken-shapes.ts', 'typescript', fixture('broken-shapes.ts')],
      ['src/broken-shapes.tsx', 'tsx', fixture('broken-shapes.tsx')],
      ['src/torture.tsx', 'tsx', fixture('torture.tsx')],
      ['src/variance.ts', 'typescript', 'export interface E<out A, in B> { f(b: B): A; }\nclass C<in out T> { m() { n(); } }\n'],
      ['src/flow.js', 'tsx', '// @flow\nimport typeof X from "./x";\ntype E = {| a: ?string |};\nexport function f(x: ?number) { return g(x); }\n'],
      ['src/preparse-kotlin.kt', 'kotlin', fixture('preparse-kotlin.kt')],
      ['src/broken-funinterface.kt', 'kotlin', fixture('broken-funinterface.kt')],
      ['src/broken-shapes.kt', 'kotlin', fixture('broken-shapes.kt')],
      ['src/torture.kt', 'kotlin', fixture('torture.kt')],
      ['src/guard.kt', 'kotlin', 'fun f(x: Any, n: Int) = when (x) {\n    is String if n > 0 -> g(x)\n    else -> 0\n}\n'],
    ];

    it('buffers are equal on every text, but for a re-export read as written', () => {
      const kernel = getKernel() as KernelModule;
      for (const [filePath, language, text] of TEXTS) {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${filePath}, ${variant}`;
          const pre = hook(language, filePath, t);
          let hoisted: KernelBuffers | string;
          let applied: KernelBuffers | string;
          try {
            hoisted = kernel.extractFile(filePath, pre, language, BUDGET_MS);
          } catch (err) {
            hoisted = String((err as Error).message);
          }
          try {
            applied = kernel.extractFileAsWritten!(filePath, t, language, BUDGET_MS);
          } catch (err) {
            applied = String((err as Error).message);
          }
          if (typeof hoisted === 'string' || typeof applied === 'string') {
            expect(applied, `${label}: the same deferral`).toBe(hoisted);
            continue;
          }
          if (pre !== t && blanksExportTypeStar(t)) {
            // The route restored these on the decoded path; the kernel reads them
            // as written, and its decoded result is the reference's (no text
            // here holds a `require`, which the route reads beside the tables).
            expect(t.includes('require'), label).toBe(false);
            expectSame(label, decodeExtractBuffers(applied, filePath, language), reference(filePath, t, language));
            continue;
          }
          sameBuffers(label, hoisted, applied);
        }
      }
    });
  });
});
