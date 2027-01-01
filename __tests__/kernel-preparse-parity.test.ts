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
 *   3b. JavaScript and JSX: `renameReservedJsxNames` and its steps
 *      (`reservedJsxNameSpans`, `mayHoldJsx`, `endsOnValue`, `readJsxName`,
 *      the reference's own functions, transpiled as they are), one shape
 *      each and every place the reading stops; the walker reading every text
 *      as written on the tree of the text the hook wrote (`readAsWritten`),
 *      and the stand-in hand-off to the wasm extractor, which ends.
 *   3c. C: `preParseCSource` and each of its functions alone (the input the
 *      composition gives it, and the text itself) against the reference's,
 *      the two faults that change the text's length, the text the hook
 *      cannot hold, bytes against units, the mask memo, the parse budget.
 *   3d. C++: `preParseCppSource` and each of its functions alone (with the
 *      memo the composition gives a span pass, and the mask it keeps), the
 *      Metal and CUDA dialects by path and by content, multiline annotations,
 *      directive and raw string restoration, a CRLF file,
 *      the scanners, the path's lowercasing, the parse budget.
 *   3e. Objective-C: `rewriteRctExternShims` and its functions alone (the
 *      reference's module-local ones too), the two rewrites it shares with C
 *      given the text the composition gives them, the hook on bytes and on
 *      units, the cheap test, and the hook's output kept the same length.
 *   3f. ArkTS: TypeScript's hook under its own id, its re-exports read as
 *      written in the kernel, the route, an older binary, a deferral.
 *   3m. Objective-C++: a `.mm` file read whole by the kernel, a document of
 *      kind `objcpp` (`splitObjcpp` and each of its functions alone, the
 *      reference's module-local ones too; the texts of the reads in order;
 *      `checkCppPass` alone; the merge alone; every exit of `extractObjcpp`;
 *      a part that defers or runs past the budget; an older binary and an
 *      older route; the parse worker's fast path; the kill switch).
 *   3g. The CommonJS references of a whole file (`commonJsRequireRefs`),
 *      written by the kernel after its walker's rows for a binary that lists
 *      them (`contractInfo().commonJsRequires`): the references alone, every
 *      entry point (tryKernelExtract, the fast path with the worker's
 *      transport, extractFromSource), the text they are read from, an older
 *      binary, the hoisted entry, a deferral, a document's parts.
 *   3n. The methods a C++ file's own macros define (`appendCppMacroMethods`),
 *      minted by the kernel after its walker's rows for a binary that says so
 *      (`contractInfo().cppMacroMethods`) when the caller asks: each function
 *      of the pass alone against the reference's (its module-local ones
 *      too), the whole result through every entry point, the route's
 *      request, the old call shapes, an older binary and an older route, a
 *      deferred and a timed-out file, an Objective-C++ file's C++ part.
 *   4. The hoisted call (`extractFile` given the TypeScript hook's output)
 *      against the kernel-applied call, on every fixture and text above, the
 *      applied call's CommonJS references accounted for.
 *   5. Pascal: `preParsePascal` and each of its functions alone (the reference
 *      exports only the hook: its functions are read from the file as it is),
 *      the signatures read as written.
 *   6. PHP, Swift, VB.NET and COBOL: `phpBraceOffsetsAsBrackets` with
 *      `phpCodeOnly`, `joinSwiftCompositionContinuations` with its two
 *      patterns, `ensureTrailingNewline`, COBOL's free-format shift with
 *      `terminateSqlIncludes`; each named function alone (a private one read
 *      out of its module's source and compiled alone: the reference itself);
 *      for the two hooks that make the text longer, every line, column and
 *      text against the reference's, and the parse budget of the text the
 *      hook wrote.
 *
 * Every line-end variant is made in memory, so no checkout can normalize it
 * away. Native checks skip when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1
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
import { NONE, REF, REF_ROW_SIZE, REF_FLAG_FILE_PATH, REF_LANGUAGE_FILE } from '../src/extraction/kernel/layout';
import { EDGE_KINDS } from '../src/types';
import { kernelWritesCommonJsRequires, materializeKernelResult } from '../src/extraction/kernel';
import type { ExtractionResult, Language } from '../src/types';
import { preParsePascal } from '../src/extraction/languages/pascal-preparse';
import ts from 'typescript';
import { joinSwiftCompositionContinuations } from '../src/extraction/languages/swift';
import { ensureTrailingNewline } from '../src/extraction/languages/vbnet';
import { resolveParseBudgetMs, resolveParseTimeoutMs } from '../src/extraction/parse-budget';
import { cPreParseReference, referenceStep, compositionInputs, C_COMPOSITION } from './c-preparse-reference';
import { cppPreParseReference, cppCompositionInputs, cppReferenceStep, CPP_COMPOSITION, CPP_SPAN_STEPS } from './cpp-preparse-reference';
import { objcPreParseReference, objcReferenceStep } from './objc-preparse-reference';
import { objcppReference, type ObjcppReference } from './objcpp-reference';
import { splitObjcpp } from '../src/extraction/languages/objcpp';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { rewriteRctExternShims } from '../src/extraction/languages/objc-rn-extern';
import { renameReservedJsxNames } from '../src/extraction/languages/jsx-reserved-names';
import { commonJsRequireRefs } from '../src/extraction/commonjs-requires';
import { kernelMintsCppMacroMethods, kernelMintedCppMacroMethods } from '../src/extraction/kernel';
import { cppMacroMethodsReference } from './cpp-macro-methods-reference';
import { appendCppMacroMethods } from '../src/extraction/languages/cpp-macro-methods';
import { pushAll } from '../src/utils';
import {
  blankCDesignatedMacroArgs,
  blankCppAnnotationMacroCalls,
  blankCppInlineAnnotationMacros,
} from '../src/extraction/languages/c-cpp';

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
/** Pascal's fixtures: every construct its hook rewrites, and the walker's own. */
const PASCAL_FIXTURES = [
  'preparse-pascal.pas',
  'Torture.pas',
  'TortureMore.pas',
  'TortureEdge.pas',
  'TortureChains.pas',
  'TortureOneLine.pas',
  'TortureProgram.dpr',
  'TortureInclude.inc',
  'broken-shapes.pas',
  'broken-wide.pas',
];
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

/**
 * Every function of `pascal-preparse.ts`, read from the file as it is (the reference exports
 * only `preParsePascal`): the file transpiled whole, with an export of each function appended,
 * so each of Pascal's functions alone is compared with the reference's own.
 */
function pascalReference(): Record<string, (...args: any[]) => any> {
  const file = path.join(__dirname, '..', 'src', 'extraction', 'languages', 'pascal-preparse.ts');
  const src = fs.readFileSync(file, 'utf8');
  const names = [...src.matchAll(/^(?:export )?function (\w+)/gm)].map((m) => m[1]);
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', `${js}\nmodule.exports.__all = { ${names.join(', ')} };`)(mod, mod.exports);
  const all = mod.exports.__all as Record<string, (...args: any[]) => any>;
  expect(Object.keys(all).length, 'the functions of pascal-preparse.ts').toBeGreaterThan(30);
  return all;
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

/** Runs `fn` with a binary whose contract lists every hook but `language`'s: the route hoists that language. */
function withoutPreParseOf<T>(language: string, fn: () => T): T {
  const kernel = getKernel() as KernelModule;
  const contractInfo = kernel.contractInfo;
  kernel.contractInfo = () => {
    const info = contractInfo.call(kernel);
    info.preParse = (info.preParse ?? []).filter((l) => l !== language);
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

/**
 * The rows and the arena bytes `extractFileAsWritten` appends for a file's
 * CommonJS references (`contractInfo().commonJsRequires`), from the
 * reference's own references: read from the text `TreeSitterExtractor`
 * reads them from (the hook's text for TypeScript and TSX, the text as
 * written for JavaScript and JSX), each from the file node's row, kind
 * `imports`, carrying the decode call's path and language.
 */
function requireRows(filePath: string, language: Language, written: string): { rows: Buffer[]; names: Buffer[] } {
  const rows: Buffer[] = [];
  const names: Buffer[] = [];
  const read = language === 'javascript' || language === 'jsx' ? written : hook(language, filePath, written);
  for (const r of commonJsRequireRefs(filePath, read, language)) {
    const name = Buffer.from(r.referenceName, 'utf8');
    const row = Buffer.alloc(REF_ROW_SIZE);
    row.writeUInt32LE(0, REF.fromIdx); // the file node's row
    row.writeUInt8(EDGE_KINDS.indexOf('imports'), REF.kind);
    row.writeUInt8(REF_FLAG_FILE_PATH, REF.flags);
    row.writeUInt8(REF_LANGUAGE_FILE, REF.language);
    row.writeUInt32LE(r.line, REF.line);
    row.writeUInt32LE(r.column, REF.column);
    row.writeUInt32LE(name.length, REF.referenceName + 4); // the offset is set where it is placed
    row.writeUInt32LE(NONE, REF.candidates);
    row.writeUInt32LE(NONE, REF.fromIdStr);
    rows.push(row);
    names.push(name);
  }
  return { rows, names };
}

/** `b` with `rows` after its refs and their names at the end of its arena, the meta's counts moved: what `extractFileAsWritten` writes after its walker when asked. */
function withRequireRows(b: KernelBuffers, { rows, names }: { rows: Buffer[]; names: Buffer[] }): KernelBuffers {
  if (rows.length === 0) return b;
  let off = b.arena.length;
  const placed = rows.map((row, i) => {
    const r = Buffer.from(row);
    r.writeUInt32LE(off, REF.referenceName);
    off += names[i]!.length;
    return r;
  });
  const meta = Buffer.from(b.meta);
  meta.writeUInt32LE(meta.readUInt32LE(META.refCount) + rows.length, META.refCount);
  meta.writeUInt32LE(off, META.arenaLen);
  return { ...b, meta, refs: Buffer.concat([b.refs, ...placed]), arena: Buffer.concat([b.arena, ...names]) };
}

/**
 * Runs `fn` with a binary that does not say it writes a file's CommonJS
 * references (its contract lists no `commonJsRequires`, its hooks still
 * listed): the route then never asks `extractFileAsWritten` for them (its
 * sixth argument), and the binary writes none unasked, so this is the binary
 * as one built before them. Each call's sixth argument is checked.
 */
function withoutCommonJsRequires<T>(fn: () => T): T {
  const kernel = getKernel() as KernelModule;
  const contractInfo = kernel.contractInfo;
  const extractFileAsWritten = kernel.extractFileAsWritten!;
  kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) => {
    expect(args[5], `${args[0]}: not asked for its CommonJS references`).not.toBe(true);
    return extractFileAsWritten.apply(kernel, args);
  }) as KernelModule['extractFileAsWritten'];
  kernel.contractInfo = () => {
    const info = contractInfo.call(kernel);
    delete info.commonJsRequires;
    return info;
  };
  resetKernelForTests();
  try {
    expect(getKernel(), 'the patched binary loads').toBe(kernel);
    return fn();
  } finally {
    kernel.contractInfo = contractInfo;
    kernel.extractFileAsWritten = extractFileAsWritten;
    resetKernelForTests();
  }
}

/** The reference's functions of `jsx-reserved-names.ts`, the unexported ones included. */
interface JsxInternals {
  reservedJsxNameSpans(source: string): number[] | null;
  readJsxName(source: string, at: number, spans: number[]): number;
  endsOnValue(source: string, from: number, to: number, carried: boolean): boolean;
  mayHoldJsx(source: string): boolean;
}

/**
 * JavaScript's hook module as it is, transpiled, with its internal functions
 * handed out from its own scope: each step of the kernel's port is compared
 * with the function it ports, and nothing of the reference is changed.
 */
function jsxReferenceInternals(): JsxInternals {
  const file = path.join(__dirname, '..', 'src', 'extraction', 'languages', 'jsx-reserved-names.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const noRequire = (id: string): never => {
    throw new Error(`jsx-reserved-names.ts requires nothing (${id})`);
  };
  new Function('module', 'exports', 'require', `${outputText}\nmodule.exports.__internals = { reservedJsxNameSpans, readJsxName, endsOnValue, mayHoldJsx };`)(mod, mod.exports, noRequire);
  return mod.exports.__internals as JsxInternals;
}

// Run the reference even without a staged kernel. The exact text checks every
// line ending and both declarations that a shifted directive would overwrite.
const declarations = '#define AB 1\nint y;\n#define LONGER 2\nint z;\n';
const splitAnnotations = [
  ['src/a.cu', '__launch_bounds__\n(256) k();\n' + declarations,
    ' '.repeat(17) + '\n      k();\n' + declarations],
  ['src/a.metal', 'struct V { float4 p [[\nposition]];\n' + declarations + '};\n',
    'struct V { float4 p   \n          ;\n' + declarations + '};\n'],
  ['src/launch.cu', 'void f() { k<<<g,\nb>>>(x); }\n', 'void f() { k     \n    (x); }\n'],
] as const;

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('multiline CUDA and Metal annotations with %s', (_, eol) => {
  it.each(splitAnnotations)('keeps line endings and declarations in %s', (file, input, expected) => {
    const text = input.replaceAll('\n', eol);
    const want = expected.replaceAll('\n', eol);
    const raw = 'auto r = R"(x)";' + eol;
    expect.soft(hook('cpp', file, text)).toBe(want);
    expect(hook('cpp', file, text + raw)).toBe(want + raw);
  });
});

describe.each([['ASCII', ''], ['wide', '/* λ😀 */\r\n']])('unclosed macro calls in %s text', (_, prefix) => {
  const cases = [
    {
      name: 'blank_cpp_annotation_macro_calls',
      run: blankCppAnnotationMacroCalls,
      header: prefix,
      unclosed: 'FOO(\r\n',
      inner: String.raw`  BAR("a\" ) (", "two\\", ')', nested(1)` + '\r\n) int value;\r\n',
      tail: ' int value;\r\n',
      blanked: (text: string) => '  ' + text.slice(2).replace(/[^\r\n]/g, ' '),
    },
    {
      name: 'blank_cpp_inline_annotation_macros',
      run: blankCppInlineAnnotationMacros,
      header: prefix,
      unclosed: 'UPARAM(\r\n',
      inner: String.raw`UMETA("a\" ) (", "two\\", ')', nested(1)` + '\r\n) int value;\r\n',
      tail: ' int value;\r\n',
      blanked: (text: string) => text.replace(/[^\r\n]/g, ' '),
    },
    {
      name: 'blank_c_designated_macro_args',
      run: blankCDesignatedMacroArgs,
      header: prefix + 'int x = 1;\r\n',
      unclosed: 'FOO(\r\n',
      inner: 'BAR(.member = "(", nested(1),\r\n .other = 2\r\n));\r\n',
      tail: ');\r\n',
      blanked: (text: string) => 'BAR(' + text.slice(4).replace(/[^\n]/g, ' '),
    },
  ];

  describe.each(cases)('$name', ({ name, run, header, unclosed, inner, tail, blanked }) => {
    const raw = 'const char *raw = R"x(\r\nFOO(()\r\nUPARAM(()\r\n)x";\r\n';
    const outer = header + unclosed.repeat(4) + raw;
    const expected = outer + blanked(inner.slice(0, -tail.length)) + tail;
    const nested = outer + inner;
    const checkGrowth = (preprocess: (source: string) => unknown, time?: (source: string) => number) => {
      const measure = (count: number) => {
        const source = header + unclosed.repeat(count);
        expect(preprocess(source)).toBe(source);
        if (time) return time(source);
        return Math.min(...[1, 2, 3].map(() => {
          const start = performance.now();
          preprocess(source);
          return performance.now() - start;
        }));
      };
      const small = measure(1500);
      const large = measure(12000);
      expect(large, `${small.toFixed(2)} ms at 1500 calls, ${large.toFixed(2)} ms at 12000`).toBeLessThan(Math.max(20, small * 24));
    };

    it('keeps the unmatched opener and rewrites the balanced inner call in TypeScript', () => {
      expect(run(nested)).toBe(expected);
    });

    it.skipIf(!kernelBuilt)('keeps the unmatched opener and rewrites the balanced inner call in the kernel', () => {
      expect(step(name, nested)).toBe(expected);
    });

    it('scales with the number of unmatched calls in TypeScript', () => checkGrowth(run), 10000);
    it.skipIf(!kernelBuilt)('scales with the number of unmatched calls in the kernel', () => {
      checkGrowth(
        (source) => step(name, source),
        (source) => getKernel()!.debugPreParseStepTime!(name, source, '', 3),
      );
    }, 10000);
  });
});

it('bounds designated macro argument scans for balanced nested calls', () => {
  const source = 'OUTER(\n' + 'INNER(\n'.repeat(512) + 'x = 1\n' + ');\n'.repeat(513);
  let scanned = 0;
  let result: string;
  const slice = String.prototype.slice;
  String.prototype.slice = function (this: string, start: number, end?: number): string {
    if (this.valueOf() === source) scanned += (end ?? source.length) - start;
    return slice.call(this, start, end);
  };
  try {
    result = blankCDesignatedMacroArgs(source);
  } finally {
    String.prototype.slice = slice;
  }
  expect(result).toBe(source);
  expect(scanned).toBeLessThanOrEqual(source.length);
});

it('bounds designated macro argument scans for unmatched brackets in one call', () => {
  const args = 'value = 1, ' + '[ '.repeat(512);
  const source = `OUTER(${args});\nLATER([0] = 1);\n`;
  let scanned = 0;
  let result: string;
  const indexOf = String.prototype.indexOf;
  String.prototype.indexOf = function (this: string, needle: string, position = 0): number {
    if (needle === ']' && this.valueOf() === args) scanned += args.length - position;
    return indexOf.call(this, needle, position);
  };
  const test = RegExp.prototype.test;
  RegExp.prototype.test = function (input: string): boolean {
    // The original matcher reads to the end for each eligible '[' in these arguments.
    if (input === args && this.source.includes(String.raw`\[[^\]]+\]`)) {
      for (let i = input.indexOf('['); i !== -1; i = input.indexOf('[', i + 1)) {
        scanned += input.length - i;
      }
    }
    return test.call(this, input);
  };
  try {
    result = blankCDesignatedMacroArgs(source);
  } finally {
    RegExp.prototype.test = test;
    String.prototype.indexOf = indexOf;
  }
  expect(result).toBe(`OUTER(${args});\nLATER(       );\n`);
  expect(scanned).toBeLessThanOrEqual(source.length);
});

it.skipIf(!kernelBuilt)('scales for unmatched brackets in one kernel macro call', () => {
  const name = 'blank_c_designated_macro_args';
  const measure = (count: number) => {
    const source = `OUTER(value = 1, ${'[ '.repeat(count)});\n`;
    expect(step(name, source)).toBe(source);
    return getKernel()!.debugPreParseStepTime!(name, source, '', 3);
  };
  const small = measure(2000);
  const large = measure(16000);
  expect(large, `${small.toFixed(2)} ms at 2000 brackets, ${large.toFixed(2)} ms at 16000`).toBeLessThan(Math.max(20, small * 24));
}, 10000);

describe('bracket designators in macro arguments', () => {
  const cases = [
    ['[] = 1', false],
    ['[x] == 1, [] = 1', false],
    ['[x]\u0085= 1', false],
    ['[x] =', false],
    ['[ [x]\r\n\uFEFF= 😀', true],
    ['[x] == 1, [y]\u00a0= =1', true],
    ['[x .field = 1] == 2', true],
    ['[x .field = 1', true],
    ['" [x] = 1"', true],
    ['/* [λ] = 😀 */', true],
    ['ordinary = 1, R"tag([x] = 1)tag"', false],
  ] as const;
  const call = (args: string) => `OUTER(${args});\r\n`;
  const source = cases.map(([args]) => call(args)).join('');
  const expected = cases.map(([args, blank]) => call(blank ? args.replace(/[^\n]/g, ' ') : args)).join('');

  it('keeps exact output in TypeScript', () => {
    expect(blankCDesignatedMacroArgs(source)).toBe(expected);
  });

  it.skipIf(!kernelBuilt)('keeps exact output in the kernel', () => {
    expect(step('blank_c_designated_macro_args', source)).toBe(expected);
  });
});

describe('balanced designated macro arguments', () => {
  const raw = 'R"tag(\r\nFAKE(.hidden = 5);\r\n)tag"';
  const first = '.field = /* λ😀 */ 2';
  const second = '[2] = "café"';
  const wrapped = '\r\nINNER(.nested = 1);\r\n';
  const lines = (a: string, b: string, c: string) => [
    'OUTER(',
    `RAW(${raw});`,
    'KEEP(ordinary = 1);',
    `FIRST(${a});`,
    `SECOND(${b});`,
    ') declaration;',
    `WRAPPED(${c});`,
  ].join('\r\n');
  const source = lines(first, second, wrapped);
  const expected = lines(first.replace(/[^\n]/g, ' '), second.replace(/[^\n]/g, ' '), wrapped.replace(/[^\n]/g, ' '));

  it('keeps exact output for nested and sibling calls in TypeScript', () => {
    expect(blankCDesignatedMacroArgs(source)).toBe(expected);
  });

  it.skipIf(!kernelBuilt)('keeps exact output for nested and sibling calls in the kernel', () => {
    expect(step('blank_c_designated_macro_args', source)).toBe(expected);
  });
});

describe.skipIf(!kernelBuilt)('pre-parse hooks in the kernel', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'tsx', 'javascript', 'csharp', 'c', 'cpp', 'objc', 'arkts', 'svelte', 'razor', 'jsx', 'vue']);
    await loadGrammarsForLanguages(['kotlin']);
  });

  beforeAll(async () => {
    await loadGrammarsForLanguages(['php', 'swift', 'vbnet', 'cobol']);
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
    const PHP_TEXT = '<?php\nfunction f($s) { return $s{0} . g(); }\n';
    const SWIFT_TEXT = 'final class S {\n  typealias C = A.Client\n    & B.Client\n  func f() { g() }\n}\n';
    const VB_TEXT = 'Module M\n  Sub F()\n    G()\n  End Sub\nEnd Module';
    const COBOL_TEXT = 'IDENTIFICATION DIVISION.\nPROGRAM-ID. A.\nPROCEDURE DIVISION.\nMAIN-PARA.\n    CALL "B"\n    STOP RUN.\n';
    const C_TEXT = 'static int __init f(void) { return g(); }\nvoid h(int a UNUSED) { va_arg (ap, const char *); }\n';
    const JS_TEXT = 'export const banner = <div class="b" for="x">{f()}</div>;\nexport function g() { return <this.props.as default />; }\n';
    const CPP_TEXT = 'class FOO_API Widget : public Base {\n  void Wait() LOCKS_EXCLUDED(mu_) { run(); }\n};\n';
    const OBJC_TEXT = '@interface RCT_EXTERN_MODULE(Camera, NSObject)\nRCT_EXTERN_METHOD(start)\n+ (BOOL)requiresMainQueueSetup { return NO; }\n@end\n';

    it('the contract lists the languages whose hook the kernel applies', () => {
      const info = getKernel()!.contractInfo();
      expect(info.preParse).toEqual(['csharp', 'typescript', 'tsx', 'kotlin', 'pascal', 'php', 'swift', 'vbnet', 'cobol', 'c', 'javascript', 'jsx', 'cpp', 'objc', 'arkts']);
      for (const language of ['csharp', 'typescript', 'tsx', 'kotlin', 'pascal', 'php', 'swift', 'vbnet', 'cobol', 'c', 'javascript', 'jsx', 'cpp', 'objc', 'arkts']) expect(kernelAppliesPreParse(language), language).toBe(true);
      // A language with no hook.
      for (const language of ['java']) {
        expect(kernelAppliesPreParse(language), language).toBe(false);
      }
    });

    it('the default route hands the kernel the source as written for a listed language', () => {
      for (const [language, filePath, text] of [
        ['typescript', 'src/a.ts', TS_TEXT],
        ['tsx', 'src/a.tsx', TS_TEXT],
        ['csharp', 'src/A.cs', CS_TEXT],
        ['kotlin', 'src/A.kt', KT_TEXT],
        ['php', 'src/a.php', PHP_TEXT],
        ['swift', 'src/A.swift', SWIFT_TEXT],
        ['vbnet', 'src/A.vb', VB_TEXT],
        ['cobol', 'src/a.cob', COBOL_TEXT],
        ['c', 'src/a.c', C_TEXT],
        ['javascript', 'src/a.js', JS_TEXT],
        ['jsx', 'src/a.jsx', JS_TEXT],
        ['cpp', 'src/a.cpp', CPP_TEXT],
        ['objc', 'src/A.m', OBJC_TEXT],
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
      // This binary lists every language that has a hook, so the list is read with one taken out.
      for (const [language, filePath, text] of [
        ['arkts', 'src/a.ets', 'export interface Effect<out A, in E> { run(e: E): A; }\n'],
        ['cpp', 'src/torture.cpp', fixture('torture.cpp')],
      ] as const) {
        const pre = hook(language, filePath, text);
        expect(pre, `${language}: the hook changes the text`).not.toBe(text);
        expect(kernelAppliesPreParse(language), `${language}: listed`).toBe(true);
        withoutPreParseOf(language, () => {
          expect(kernelAppliesPreParse(language), `${language}: taken out`).toBe(false);
          const direct = kernelCalls(() => tryKernelExtract(filePath, text, language));
          expect(direct.calls.map((c) => c.fn), language).toEqual(['extractFile']);
          expect(direct.calls[0]!.content === pre, `${language}: the hoisted text`).toBe(true);
        });
      }
    });

    it('a binary whose contract has no list hoists every language, and restores re-exports on the decoded path', () => {
      const barrel = 'export type * from "./types.js";\nexport { a } from "./a.js";\n';
      withOlderContract(() => {
        for (const language of ['csharp', 'typescript', 'tsx', 'kotlin', 'php', 'swift', 'vbnet', 'cobol', 'c', 'javascript', 'jsx', 'cpp', 'objc']) expect(kernelAppliesPreParse(language), language).toBe(false);
        for (const [language, filePath, text] of [
          ['typescript', 'src/a.ts', TS_TEXT],
          ['csharp', 'src/A.cs', CS_TEXT],
          ['kotlin', 'src/A.kt', KT_TEXT],
          ['php', 'src/a.php', PHP_TEXT],
          ['swift', 'src/A.swift', SWIFT_TEXT],
          ['vbnet', 'src/A.vb', VB_TEXT],
          ['cobol', 'src/a.cob', COBOL_TEXT],
          ['c', 'src/a.c', C_TEXT],
          ['javascript', 'src/plain.js', 'export function g() { return <div class="b">{f()}</div>; }\n'],
          ['cpp', 'src/a.cpp', CPP_TEXT],
          ['objc', 'src/A.m', OBJC_TEXT],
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
        for (const language of ['csharp', 'typescript', 'tsx', 'kotlin', 'php', 'swift', 'vbnet', 'cobol', 'c', 'javascript', 'jsx', 'cpp', 'objc'] as const) {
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
      process.env.CODEGRAPH_KERNEL_LANGS = 'javascript';
      expect(kernelCalls(() => tryKernelExtract('src/a.js', JS_TEXT, 'javascript')).calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
      expect(kernelCalls(() => tryKernelExtract('src/a.jsx', JS_TEXT, 'jsx')).calls).toEqual([]);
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
        ['javascript', 'src/defer.js', 'const é = <a class="x" />;\nlet x = ;\n'],
        ['jsx', 'src/defer.jsx', 'const é = <this.a for="x" />;\nlet x = ;\n'],
        ['kotlin', 'src/Defer.kt', 'fun interface É {\n    fun f(x: A.B.() -> Unit)\n}\nfun g( {\n'],
        // PHP, Swift and VB.NET are on policy Ascii too (COBOL, on All, reads its trees with errors).
        ['php', 'src/defer.php', '<?php\nfunction é($s) { return $s{0} +; }\n'],
        ['swift', 'src/Defer.swift', 'struct É {\n  typealias C = A\n    & B\n  func f( {\n}\n'],
        ['vbnet', 'src/Defer.vb', 'Module É\n  Sub F(\nEnd Module'],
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
      const svelteJs = '<script>\n  export const banner = <div class="b" for="x">{f()}</div>;\n  const m = require("./m");\n</script>\n<p>{g()}</p>\n';
      const vueJsx = '<script lang="jsx">\nexport default {\n  render() {\n    return <label for="name" class="field">{helper("f")}</label>;\n  }\n};\n</script>\n';
      const razorJs = '<p>x</p>\n<script>\n  const el = <this.props.as class="x" />;\n</script>\n';
      const check = (): void => {
        for (const [language, filePath, text] of [
          ['svelte', 'src/A.svelte', svelte],
          ['razor', 'Pages/A.razor', razor],
          ['svelte', 'src/J.svelte', svelteJs],
          ['vue', 'src/J.vue', vueJsx],
          ['razor', 'Pages/J.razor', razorJs],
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

    it('a part read one by one (the Objective-C++ extractor\'s extractWithGrammar): each part given as written, its hook applied in the kernel', () => {
      const text = fixture('torture-objcpp.mm');
      // A binary that reads `.mm` files whole (3m) is handed the file as written, once.
      const whole = kernelCalls(() => extractFromSource('src/torture-objcpp.mm', text, 'objc'));
      expect(whole.calls.map((c) => c.fn)).toEqual(['extractDocument']);
      expectSame('objcpp document', whole.value, reference('src/torture-objcpp.mm', text, 'objc'));
      // Read one by one, the extractor's way (the reference and the fallback): each read through the route.
      const routed = kernelCalls(() =>
        objcppReference().extractObjcpp('src/torture-objcpp.mm', text, (t, language) => tryKernelExtract('src/torture-objcpp.mm', t, language)!)!
      );
      expect(routed.calls.length).toBeGreaterThan(0);
      // Both of its languages are listed (the route decides each read by its language): each part is handed over as written, and the kernel applies the C++ hook with the .mm's
      // path, as the reference does, and Objective-C's.
      expect(routed.calls.every((c) => c.fn === 'extractFileAsWritten'), 'each part as written').toBe(true);
      expect(new Set(routed.calls.map((c) => c.language)), 'both languages are read').toEqual(new Set(['cpp', 'objc']));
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
      for (const language of ['java']) {
        expect(() => kernel.extractFileAsWritten!('src/a.x', 'let a = 1;\n', language, BUDGET_MS), language).toThrow(/applies no pre-parse hook/);
        expect(() => kernel.debugPreParse!(language, 'src/a.x', 'let a = 1;\n'), language).toThrow(/applies no pre-parse hook/);
      }
    });

    it('pascal: the source as written to the kernel; an older contract hoists with the text as written; a form is a document', async () => {
      await loadGrammarsForLanguages(['pascal']);
      const text = 'unit U;\ninterface\nprocedure P(const [ref] A: Integer);\nimplementation\nprocedure P(const [ref] A: Integer);\nbegin\n  for var I in L do Q(I);\nend;\nend.\n';
      expect(hook('pascal', 'src/U.pas', text), 'the hook changes the text').not.toBe(text);
      const direct = kernelCalls(() => tryKernelExtract('src/U.pas', text, 'pascal'));
      expect(direct.calls).toEqual([{ fn: 'extractFileAsWritten', language: 'pascal', content: text }]);
      // Signatures read the text as written (signatureAsWritten): the blanked attribute shows.
      expect(direct.value!.nodes.filter((n) => n.name === 'P').map((n) => n.signature)).toContain('(const [ref] A: Integer)');
      expectSame('pascal', direct.value!, reference('src/U.pas', text, 'pascal'));
      const raw = kernelCalls(() => tryKernelExtractRaw('src/U.pas', text, 'pascal'));
      expect(raw.calls).toEqual([{ fn: 'extractFileAsWritten', language: 'pascal', content: text }]);
      expectSame('pascal raw', decodeExtractBuffers(raw.value!.buffers as KernelBuffers, 'src/U.pas', 'pascal'), reference('src/U.pas', text, 'pascal'));
      // An older contract: the hoist, the text as written the fifth argument.
      withOlderContract(() => {
        expect(kernelAppliesPreParse('pascal')).toBe(false);
        const kernel = getKernel() as KernelModule;
        const own = kernel.extractFile;
        const seen: Array<[string, string | undefined]> = [];
        kernel.extractFile = ((...args: Parameters<KernelModule['extractFile']>) => {
          seen.push([args[1], args[4]]);
          return own.apply(kernel, args);
        }) as KernelModule['extractFile'];
        try {
          expectSame('pascal hoisted', tryKernelExtract('src/U2.pas', text, 'pascal')!, reference('src/U2.pas', text, 'pascal'));
        } finally {
          kernel.extractFile = own;
        }
        expect(seen).toEqual([[hook('pascal', 'src/U2.pas', text), text]]);
      });
      // The kill switch: no kernel call.
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelAppliesPreParse('pascal')).toBe(false);
      expect(kernelCalls(() => tryKernelExtract('src/U3.pas', text, 'pascal')).calls).toEqual([]);
      delete process.env.CODEGRAPH_KERNEL;
      // A Delphi form is a document read as written by its reader, never given the hook.
      const form = fixture('torture.dfm');
      const routed = kernelCalls(() => tryKernelExtract('src/Main.dfm', form, 'pascal'));
      expect(routed.calls.map((c) => c.fn)).toEqual(['extractDocument']);
      expect(routed.calls[0]!.content === form, 'the form as written').toBe(true);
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

  // --- 3b. JavaScript and JSX ------------------------------------------------------

  describe('3b. JavaScript and JSX', () => {
    const R = jsxReferenceInternals();
    const LANGUAGES: Array<[Language, string]> = [
      ['javascript', 'src/a.js'],
      ['jsx', 'src/a.jsx'],
    ];
    const ascii = (t: string): boolean => /^[\x00-\x7f]*$/.test(t);
    const nest = (k: number): string => `x = ${'<a class="x">'.repeat(k)}${'</a>'.repeat(k)};\n`;

    /** The hook, each named function alone, and the steps at every offset of a short text. */
    function assertJsSteps(t: string, label: string): void {
      expect(step('rename_reserved_jsx_names', t), `${label}: renameReservedJsxNames`).toBe(renameReservedJsxNames(t));
      expect(step('reserved_jsx_name_spans', t), `${label}: reservedJsxNameSpans`).toEqual(R.reservedJsxNameSpans(t));
      expect(step('may_hold_jsx', t), `${label}: mayHoldJsx`).toBe(R.mayHoldJsx(t));
      if (ascii(t)) {
        // The path an all-ASCII text takes: its bytes, not converted.
        expect(step('rename_reserved_jsx_names_bytes', t), `${label}: on bytes`).toBe(renameReservedJsxNames(t));
        expect(step('reserved_jsx_name_spans_bytes', t), `${label}: spans on bytes`).toEqual(R.reservedJsxNameSpans(t));
      }
      // A stand-in keeps every offset: the same units and the same bytes.
      const out = renameReservedJsxNames(t);
      expect(out.length, label).toBe(t.length);
      expect(Buffer.byteLength(out), label).toBe(Buffer.byteLength(t));
      if (t.length > 400) return;
      for (let at = 0; at <= t.length + 1; at++) {
        const spans: number[] = [];
        const end = R.readJsxName(t, at, spans);
        if (at <= t.length) expect(step('read_jsx_name', t, String(at)), `${label}: readJsxName at ${at}`).toEqual({ end, spans });
      }
      for (let to = 0; to <= t.length; to++) {
        for (const from of new Set([0, to >> 1, Math.max(0, to - 3), to])) {
          for (const carried of [false, true]) {
            expect(step('ends_on_value', t, `${from} ${to} ${carried}`), `${label}: endsOnValue(${from}, ${to}, ${carried})`).toBe(
              R.endsOnValue(t, from, to, carried)
            );
          }
        }
      }
    }

    const words = 'break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with'.split(' ');
    const SHAPES: Array<[string, string]> = [
      ['every reserved word as an attribute', `const el = <div ${words.map((w) => `${w}="x"`).join(' ')} />;\n`],
      ['every reserved word as a link of an element name', words.map((w) => `const ${w}_ = <M.${w} a:${w}={1} ${w}:b />;`).join('\n') + '\n'],
      ['no value, a spread, dashed and namespaced names', 'const a = <NotFound default />;\nconst b = <Tab new {...rest}>x</Tab>;\nconst c = <div data-for="c" aria-in="d" attr:class="e" class:on={f} />;\n'],
      ['a link of an element name', 'const a = <this.props.as size="s" />;\nconst b = <this.W>x</this.W>;\nconst c = <Icons.default />;\nconst d = <a.b.c.for />;\n'],
      ['an element as an attribute value and in a template', 'const a = <A icon=<b class="x" /> />;\nconst s = `a ${<b for="y" />} c $ \\` ${"}"}`;\n'],
      ['fragments', 'const f = <><a class="b" /></>;\nconst g = <></>;\nconst h = <>{<i for="x" />}</>;\n'],
      ['where an expression starts', 'function f() { return <div class="a" />; }\nfunction* g() { yield <a class="a" />; }\nconst h = typeof <i for="x" />;\nswitch (x) { case <b in="1" />: break; default: void <c do="2" />; }\nthrow <d new="3" />;\nconst k = a instanceof <e class="4" />;\nconst l = delete <f for="5" />;\nconst m = await <g class="6" />;\nif (a) x; else <h do="7" />;\n'],
      ['a member name is a value, a spread\'s is not', 'const a = mod.default < 3 ? "</" : 1;\nfunction* g() { const b = [...yield <i class="x" />]; }\nconst c = a.return <b;\nconst d = x.new <y;\n'],
      ['a regular expression, a division and comments', 'const re = /<\\/?[a-z]+ class="/g; const half = (a + b) / 2; // don\'t\n/* " */ const q = "/", r = /[/]class="x"/i, s = x / y / z;\nconst el = <i class="x" />;\nreturn /a\\/b/.test(s) ? <b for="y" /> : 1;\n'],
      ['shifts and postfix operators', 'const m = 1<<bits, n = a<<=2, p = i++ < j, q = k-- <l;\nconst el = <i class="x" />;\n'],
      ['strings with escapes and escaped line breaks', 'const a = "x\\"y\\\\", b = \'it\\\'s\', c = "one \\\n two", d = "three \\\r\n four", e = "\\\\\\"";\nconst el = <i class="x" />;\n'],
      ['a string that holds U+2028 and U+2029', 'const s = "a b c";\nconst el = <i class="x" />;\n'],
      ['JSX text with quotes and slashes', 'const el = <p class="a">Don\'t "quote" me // not a comment /* nor this ` nor a template</p>;\nconst b = <i for="x" />;\n'],
      ['comments inside a tag', 'const el = <div /* a */ class="x" // b\n for="y" />;\n'],
      ['closing tags with spaces', 'const el = <div class="x">a</ div >;\nconst b = <this.a>b</  this.a\n>;\n'],
      ['names that end like a stand-in, and names outside ASCII', 'export const keep_$ = <a class="_$" />;\nconst é = <b for="é" />;\nconst c = <Ünit.default x />;\nconst d = <a😀 class="😀" />;\n'],
      ['spaces JavaScript has and the scan does not', 'const el = <div class="x" />;\nconst b = <i for="y" />;\nconst c = <i\u000bclass="z" />;\n'],
      ['a `</` in a string only', 'const s = "</b>"; class Foo { for() { return new Foo(); } }\n'],
      ['no `</` or `/>`', 'const a = b < c > d;\nconst e = <div class="x">;\n'],
      ['empty', ''],
      // Every place the reading stops (`return null`): nothing is renamed.
      ['stops: an element never closed', 'const el = <div class="x">;\nconst b = <i/>;\n'],
      ['stops: a string never closed', 'const el = <div class="x" />;\nconst s = "oops;\n'],
      ['stops: a template never closed', 'const el = <div class="x" />;\nconst s = `oops;\n'],
      ['stops: a string over an unescaped line break', 'const el = <div class="x" />; const s = \'a\nb\';\n'],
      ['stops: a block comment never closed in code', 'const el = <div class="x" />; /* open\n'],
      ['stops: a block comment never closed in a tag', 'const el = <div class="x" /* open\n'],
      ['stops: a slash in a tag', 'const el = <div class="x" /x />;\n'],
      ['stops: no attribute in a tag', 'const el = <div class="x" 5 />;\n'],
      ['stops: an unquoted value', 'const el = <div class="x" a=b />;\n'],
      ['stops: an attribute string never closed', 'const el = <div class="x" a=\'b />;\n'],
      ['stops: a closing tag with no name', 'const el = <div class="x">a</ 1>;\n'],
      ['stops: a closing tag never closed', 'const el = <div class="x">a</div;\n'],
      ['stops: a `<` in text that opens nothing', 'const el = <div class="x">a<1</div>;\n'],
      ['stops: an expression in text never closed', 'const el = <div class="x">{a</div>\n'],
      ['stops: text never closed', 'const el = <div class="x">abc'],
      ['stops: a brace too many', 'const el = <div class="x" />; }\n'],
      ['stops: a brace never closed', '{ const el = <a class="x" />;\n'],
      ['stops: a name that is no name', 'const el = <div class="x" />; const b = <a.1 />;\n'],
    ];

    for (const [name, text] of SHAPES) {
      it(`${name}: the hook, its steps and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          for (const [language, filePath] of LANGUAGES) {
            const label = `${name}, ${variant}, ${language}`;
            assertHookParity(language, filePath, t, label);
            if (language === 'javascript') assertJsSteps(t, label);
            assertRouteParity(`src/${variant.replace(/\W/g, '')}/${path.basename(filePath)}`, t, language, ascii(t));
          }
        }
      });
    }

    it('MAX_FRAMES: 3,999 frames above the file\'s are read, 4,000 stop the reading', () => {
      for (const k of [3999, 4000]) {
        const t = nest(k);
        expect(R.reservedJsxNameSpans(t) === null, `${k}`).toBe(k === 4000);
        expect(step('reserved_jsx_name_spans', t)).toEqual(R.reservedJsxNameSpans(t));
        for (const [language, filePath] of LANGUAGES) assertHookParity(language, filePath, t, `${k} frames, ${language}`);
      }
    });

    for (const [name, language] of [
      ['preparse-jsx-names.jsx', 'jsx'],
      ['preparse-jsx-names.jsx', 'javascript'],
      ['broken-shapes.js', 'javascript'],
      ['broken-shapes.jsx', 'jsx'],
      ['broken-template.js', 'javascript'],
      ['torture.js', 'javascript'],
    ] as const) {
      it(`fixture ${name} as ${language}`, () => {
        const text = fixture(name);
        const filePath = `src/${name.replace(/\.jsx?$/, language === 'jsx' ? '.jsx' : '.js')}`;
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity(language, filePath, t, `${name}, ${variant}`);
          expect(step('reserved_jsx_name_spans', t), `${name}, ${variant}`).toEqual(R.reservedJsxNameSpans(t));
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${path.basename(filePath)}`, t, language, false);
        }
      });
    }

    it('the names fixture changes under the hook and is read by the kernel', () => {
      const text = fixture('preparse-jsx-names.jsx');
      for (const [language, filePath] of LANGUAGES) {
        expect(hook(language, filePath, text), language).not.toBe(text);
        expect(tryKernelExtract(filePath, text, language), language).not.toBeNull();
      }
    });

    describe('read as written (readAsWritten), and the stand-in hand-off', () => {
      // Stand-ins in text the hoisted reading stores: a constant's value, an element's own name.
      const STORED =
        "import * as Icons from './icons';\nconst m = require('./m');\n" +
        'export const banner = <div class="banner" for="x">hi</div>;\n' +
        'export class Shell extends Component {\n  render() {\n    return <this.props.as class="shell"><Icons.default />{helper(this.props.label)}</this.props.as>;\n  }\n}\n';

      it('the hoisted reading stores a stand-in; the kernel applying the hook stores the file\'s own words', () => {
        const kernel = getKernel() as KernelModule;
        for (const [language, filePath] of LANGUAGES) {
          const pre = hook(language, filePath, STORED);
          expect(pre).not.toBe(STORED);
          expect(kernel.extractFile(filePath, pre, language, BUDGET_MS).arena.includes('_$'), `${language}: hoisted`).toBe(true);
          expect(kernel.extractFileAsWritten!(filePath, STORED, language, BUDGET_MS).arena.includes('_$'), `${language}: applied`).toBe(false);
          const r = tryKernelExtract(filePath, STORED, language)!;
          expect(r, language).not.toBeNull();
          expect(r.nodes.find((n) => n.name === 'banner')!.signature).toBe('= <div class="banner" for="x">hi</div>');
          expect(JSON.stringify([r.nodes, r.edges, r.unresolvedReferences])).not.toContain('_$');
          expectSame(`${language} stored`, r, reference(filePath, STORED, language));
        }
      });

      it('the route does not ask whether a stand-in was stored; an older binary still hands such a file to the wasm extractor', () => {
        const extractor = EXTRACTORS.javascript!;
        const own = extractor.standInStored!;
        let asked = 0;
        extractor.standInStored = (arena: Buffer) => {
          asked++;
          return own(arena);
        };
        try {
          for (const [language, filePath] of LANGUAGES) {
            expect(tryKernelExtract(filePath, STORED, language), language).not.toBeNull();
            expect(tryKernelExtractRaw(`raw/${filePath}`, STORED, language), language).not.toBeNull();
          }
          expect(asked, 'storesStandIn is not consulted').toBe(0);
          withOlderContract(() => {
            for (const [language, filePath] of LANGUAGES) {
              const file = `old/${filePath}`;
              expect(tryKernelExtract(file, STORED, language), language).toBeNull();
              expect(takeDeferredPreParse(file, STORED, language)).toBe(renameReservedJsxNames(STORED));
              expect(tryKernelExtractRaw(`old-raw/${filePath}`, STORED, language), language).toBeNull();
              expectSame(`${language} older`, extractFromSource(file, STORED, language), reference(file, STORED, language));
            }
          });
          expect(asked, 'an older binary consults it').toBeGreaterThan(0);
        } finally {
          extractor.standInStored = own;
        }
      });

      it('a stand-in a signature\'s length limit cuts, which the route\'s check could not see, is read as written', () => {
        // The value's signature ends inside the renamed `class`: the hoisted
        // reading stores `$__` and no `_$`, so the route kept its result.
        const text = `export const banner = <div id="x">${'a'.repeat(82)}<i class="y" /></div>;\n`;
        const kernel = getKernel() as KernelModule;
        for (const [language, filePath] of LANGUAGES) {
          const hoisted = kernel.extractFile(filePath, hook(language, filePath, text), language, BUDGET_MS);
          expect(hoisted.arena.includes('_$'), language).toBe(false);
          const signature = (r: ExtractionResult) => r.nodes.find((n) => n.name === 'banner')!.signature;
          expect(signature(decodeExtractBuffers(hoisted, filePath, language)), language).toMatch(/<i \$__\.\.\.$/);
          const r = tryKernelExtract(filePath, text, language)!;
          expect(signature(r), language).toMatch(/<i cla\.\.\.$/);
          expectSame(`${language} cut`, r, reference(filePath, text, language));
        }
      });

      it("a name of the file's own that ends like a stand-in is read by the kernel", () => {
        const text = `${STORED}export const keep_$ = helper('k');\n`;
        for (const [language, filePath] of LANGUAGES) {
          const r = tryKernelExtract(filePath, text, language);
          expect(r, language).not.toBeNull();
          expectSame(`${language} keep_$`, r!, reference(filePath, text, language));
        }
        // An older binary hands it to the wasm extractor for looking like one.
        withOlderContract(() => {
          expect(tryKernelExtract('old/keep.js', `export const keep_$ = <a class="x" />;\n`, 'javascript')).toBeNull();
        });
      });

      it('every text the walker reads is the text as written: the tree is the same, the texts are not', () => {
        // The hook's text and the file's differ only in the renamed words, at the same offsets.
        const pre = hook('javascript', 'src/a.js', STORED);
        expect(pre.length).toBe(STORED.length);
        expect(Buffer.byteLength(pre)).toBe(Buffer.byteLength(STORED));
        expect(pre.replace(/[^\r\n]/g, '.')).toBe(STORED.replace(/[^\r\n]/g, '.'));
        const r = tryKernelExtract('src/a.js', STORED, 'javascript')!;
        const refs = r.unresolvedReferences.map((x) => `${x.referenceKind} ${x.referenceName}@${x.line}:${x.column}`);
        const wanted = reference('src/a.js', STORED, 'javascript').unresolvedReferences;
        expect(refs).toEqual(wanted.map((x) => `${x.referenceKind} ${x.referenceName}@${x.line}:${x.column}`));
        expect(refs).toEqual(expect.arrayContaining(['extends Component@4:27', 'imports ./m@2:10', 'calls helper@6:58']));
      });
    });
  });

  // --- 3c. C ----------------------------------------------------------------------------

  describe('3c. C', () => {
    const PAIR = '\u{1F600}';
    /** One shape each: every function of the composition, and the reference's faults. */
    const SHAPES: Array<[string, string]> = [
      ['raw strings', 'const char *s = R"x(a "b" )y" )x";\nconst char *t = u8R"(x)" LR"--(y)--";\nvoid f(void) {\n  for_each(a, R"(;{)") {\n  }\n}\nchar c = 1\'000; /* R"( */ "R\\"(";\nconst char *u = R"(unterminated\n'],
      ['Foundation enum macros', 'typedef NS_ENUM(NSInteger, Kind) {\n  KindA,\n  KindB\n};\ntypedef CF_OPTIONS(uint32_t, Flags) { F1 = 1 };\nNS_ERROR_ENUM(Domain , Code ) { E1 };\n#define NS_ENUM(a, b) enum b\nconst char *s = "NS_ENUM(a, b)";\ntypedef NS_ENUMX(a, b) x;\n'],
      ['extern "C" guards', '#ifdef __cplusplus\nextern "C" {\n#endif\nint f(void);\n#ifdef __cplusplus\n}\n#endif\n#if defined(__cplusplus)\nx y;\n#endif\n#if  defined __cplusplusX\nz w;\n#endif\n#ifdef __cplusplus_x\nq r;\n#endif\n#ifdef __cplusplus\n#define A 1\n#endif\n'],
      ['kernel annotations and container_of', 'static int __init audit_init(void) { return 0; }\nvoid __user *buf;\nint x __ro_after_init;\nint y = container_of(p, struct foo, member);\nint z = container_of(f(p), struct foo, m) + container_of (q,\n  union  bar, n);\n____cacheline_aligned_in_smp int w;\n__init(x);\nint __init_or_modulex v;\n'],
      ['designated macro arguments', 'void f(void) {\n  RESET_CONFIG(pidProfile_t, p,\n    .pid = { [PID_ROLL] = 1 },\n    .limit = 2,\n  );\n  FOO(.a == 1);\n  BAR([0] = 1) + 1;\n  BAZ(x, .y = (1), z\n  ) ;\n}\n'],
      ['sandwiched annotations', 'static notrace void tick(void) {}\nstatic nokprobe_inline void arm(void) {}\nextern noinline_for_stack int g(void);\nstatic notrace = 1;\ninline\tnoinstr int h(void);\nxstatic notrace int k(void);\n'],
      ['C23 auto', 'void f(void) { auto hb = hbr.hb; auto int x = 1; autox y = 2; auto z == 3; auto\tw\t= 4; }\n'],
      ['parameterized annotations', 'struct file *f __free(fput) = NULL;\nstatic void __printf(4, 0) log_it(const char *fmt);\nstruct s { int n; } owners[] __counted_by(count);\n  __bpf_md_ptr(struct bpf_iter_meta *, meta);\nint a __aligned(sizeof(struct x));\n__free(a) __free(b);\nint b __aligned(f(g(1)));\n'],
      ['type keyword arguments', 'void f(void) {\n  p = kzalloc_obj(struct bpf_mount_opts);\n  q = list_first_entry(&pending,\n\t\tstruct async_entry, domain_list);\n  DEFINE_PER_CPU(struct task_struct *, ksoftirqd);\n  x = sizeof(struct T);\n  return alloc(struct irqstat);\n  int wf(struct a, struct b);\n  f((struct T *)p);\n  TP_PROTO(struct foo *bar);\n  g("(", struct s);\n  h(enum\nE, union U * *);\n}\n'],
      ['va_arg', 'void f(va_list ap) {\n  const char *s = va_arg(ap, const char *);\n  unsigned long u = va_arg(args, unsigned long);\n  int i = va_arg(ap, int);\n  void (*fp)(int) = va_arg(ap, void (*)(int));\n}\n'],
      ['va_arg with a space before its parenthesis: the text gets shorter', 'void f(va_list ap) {\n  s = va_arg (ap, const char *);\n  t = va_arg\t \t(ap, unsigned long);\n  u = va_arg (ap, int);\n}\n'],
      ['va_arg with a space and a raw string: the text as written', 'void f(va_list ap) {\n  s = va_arg (ap, const char *);\n}\nconst char *r = R"(x)";\n'],
      ['file-scope prefixed declaration macros', 'static DEFINE_PER_CPU(struct llist_head, rstat_backlog_list);\nstatic DECLARE_WORK(init_free_wq, do_free_init);\nextern DEFINE_X(a, ")");\nstatic DEFINE_RATELIMIT_STATE(ratelimit, 5 * HZ,\n 5);\n  static DEFINE_MUTEX(m) ;\nstatic DEFINE_Y(a) = 1;\n'],
      ['prefixed declaration macro initializers', 'static DEFINE_PER_CPU(struct cpuhp_cpu_state, cpuhp_state) = {\n\t.fail = CPUHP_INVALID,\n};\nstatic DEFINE_X(int, a, b) = {\n};\nstatic DEFINE_Y(unsigned \t long, yv)={\n};\nstatic DEFINE_Z(x,y) = 1\nstatic D_W(a, b) = {\n'],
      ['annotation macro calls and C return types', 'CJSON_PUBLIC(char *) cJSON_Print(const cJSON *item);\nGIT_EXTERN(int) git_blob_dup(git_blob **out, git_blob *source);\nREDIS_NO_SANITIZE("bounds")\nint f(void) { return 0; }\nsize_t JEMALLOC_NOTHROW\nJEMALLOC_ATTR(pure)\nje_sallocx(void) { }\nATTR_FORMAT(1, 2) void g(void);\n  INDENTED(int) h(void);\nAPI(int) k(void) __attribute__((format(printf, 1, 2))) NONNULL(1) {\n}\nAPI(int) m(void) NONNULLx;\n'],
      ['a return type under a line comment', 'int x; // done\nAPI(int) k(void);\nint y; /* done */\nAPI(int) j(void);\n'],
      ['trailing parameter macros', 'static int cb(int argc UNUSED, const char **argv MAYBE_UNUSED)\n{ return f(a, b FOO); }\nvoid g(struct repository *repo UNUSED) {}\nvoid h(int a UNUSEDx, int b UN);\n'],
      ['statement macros', 'void f(void) {\n  ql_foreach(iter, &list, link) {\n    visit(iter);\n  }\n  for_each_string_list_item(item, &list)\n  {\n    use(item);\n  }\n  hlist_for_each_entry_rcu(p, head, hlist,\n\t\tlockdep_is_held(&m)) {\n    x(p);\n  }\n  TEST_CONTEXT("a)") {\n  }\n  if (x) foo_each(a) { }\n  call(a);\n  for_each_subsys(ss, i)\n\tstmt;\n  XXH_ASSERT(c)\n  done();\n}\nint t[] = {\n  entry(a)\n  {1}\n};\n'],
      ['lone macro lines', '#include <glib.h>\nG_BEGIN_DECLS\nint f(void);\nFMT_BEGIN_NAMESPACE // c\nint x =\n  SOME_CONST\n  | OTHER;\nQ_OBJECT\n/* comment\n   more */\nclass_t y;\nNDEBUG\nEND_MACRO /* x */  \nint z;\ntemplate<typename T,\nNS_X_Y\n{\nMY_SOLE_MACRO\n}\n'],
      ['runs of lone macro lines', 'int x;\nPLAIN_A\nPLAIN_B\r\nPLAIN_C\nint y =\nPLAIN_D\nPLAIN_E\n{\nOF_A\nOF_B\n}\nFOO_A\n/* open\nFOO_B\n+ */ b\nint t; a /* b /* c // d\nFOO_C\nint s; a // b \r c ,\nFOO_D\nint r; a /* b */ ,\nFOO_E\nint p; /* a \r b */ c /* , */\nFOO_F\nint q;\n'],
      ['leading attribute macros', 'SEC_ATTR UINT32 LostName(VOID) { return 0; }\nINIT_TEXT static int f(void);\nMACRO unsigned int g(void);\nMACRO name(x);\n  ATTR int *h(void);\nAB int k(void);\n'],
      ['CUDA in a C header', '__global__ void k(float *a) {}\n__device__ __forceinline__ int d(void) { return 0; }\n__launch_bounds__(256, 2) void l(void);\nvoid run(void) { k<<<dim3{1,1,1}, 256>>>(p); m<<<a, b;\n c>>>(q); n<<<x\n,y>>>(r); }\n<<<<<<< HEAD\n{\n>>>>>>> branch\n'],
      ['directives written back', '#define FMT_API FMT_VISIBILITY("default")\n#define X __init\n#define LONG \\\n  __user y\nint __init f(void);\n  # define STATIC_DEF static DEFINE_X(a);\n'],
      ['named variadic defines', '#define verbose(env, fmt, args...) pr(env, fmt, ##args)\n#define G(...) g(__VA_ARGS__)\n#  define  H(a, b...) h(a, ##b)\n#define I(x) (x...)\n#define J(1x...) j\n'],
      ['unbalanced conditional branches', 'void f(void) {\n  if (a) {\n    x();\n  }\n#ifdef X\n  else if (b) {\n    y();\n  }\n#endif\n#if 0\n  if (c)\n#else\n  if (d)\n#endif\n  {\n    z();\n  }\n}\n#ifndef Y\nint g(int a) {\n#else\nint g(int a, int b) {\n#endif\n  return a;\n}\n#if 1\nint h(void) {\n#endif\n  return 0;\n}\n'],
      ['conditionals with continuations and comments', '#if defined(A) && \\\n    defined(B)\n  x(); /* { */\n#elif C\n  y(\n#else\n  z(\n#endif\n);\n#ifdef D // }\nint k = a ||\n#endif\n  b;\n'],
      ['a character outside the BMP before a type keyword argument', `/* ${PAIR} */ void f(void) { x = kzalloc_obj(struct foo); }\n/* ${PAIR}${PAIR}${PAIR} */ void g(void) { y = kzalloc_obj(struct foo); }\n`],
      ['a blank on a character outside the BMP: the text gets shorter', `/*${PAIR.repeat(8)}*/f(struct a) /* ${PAIR.repeat(3)} */\n`],
      ['a blank past the code points: the text gets longer', `/*${PAIR.repeat(10)}*/f(struct a)\nvoid g(void);\n/*${PAIR.repeat(30)}*/f(struct a *)\n`],
      ['a blank past the code points, with a raw string: the text as written', `/*${PAIR.repeat(10)}*/f(struct a)\nconst char *r = R"(x)";\n`],
      ['nothing to rewrite', 'int main(void) { return 0; }\n'],
      ['no parenthesis at all', 'int a;\nchar b;\n'],
      ['empty', ''],
    ];

    /** The text the reference writes for C (its own extractor object). */
    const refHook = (t: string): string => EXTRACTORS.c!.preParse!(t, 'src/a.c');

    /** Each function of the composition alone, on the input the composition gives it and on `t` itself. */
    function assertEachFunction(t: string, label: string): void {
      const r = cPreParseReference();
      expect(r.__internals.preParseCSource(t), `${label}: the reference's copy is the reference`).toBe(refHook(t));
      for (const [name, input, arg] of compositionInputs(t)) {
        for (const text of name === 'restore_directive_lines' || name === 'mask_cpp_raw_strings_restore' ? [input] : [input, t]) {
          // Half of a surrogate pair cannot cross N-API as it is (it becomes U+FFFD): the composition
          // can write one (the reference's code-point fault), which a function alone cannot be handed.
          if (!text.isWellFormed() || !arg.isWellFormed()) continue;
          const want = referenceStep(name, text, arg);
          if (typeof want === 'string' && !want.isWellFormed()) {
            expect(() => step(name, text, arg), `${label}: ${name} defers`).toThrow(/preparse-ill-formed/);
            continue;
          }
          expect(step(name, text, arg), `${label}: ${name}`).toEqual(want);
        }
      }
      for (const name of ['mask_cpp_code', 'mask_cpp_comments_and_literals', 'c_statement_lines']) {
        expect(step(name, t), `${label}: ${name}`).toEqual(referenceStep(name, t));
      }
      // The ASCII path (bytes), the units path and fresh masks write the same text.
      const want = refHook(t);
      if (want.isWellFormed()) {
        expect(step('pre_parse_c_source', t), `${label}: bytes`).toBe(want);
        expect(step('pre_parse_c_source_wide', t), `${label}: units`).toBe(want);
        expect(step('pre_parse_c_source_fresh_masks', t), `${label}: fresh masks`).toBe(want);
      }
    }

    for (const [name, text] of SHAPES) {
      it(`${name}: each function, the hook's text and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          assertHookParity('c', 'src/a.c', t, label);
          assertEachFunction(t, label);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/a.c`, t, 'c', false);
        }
      });
    }

    for (const name of ['preparse-c.c', 'torture.c', 'torture-macros.c', 'broken-shapes.c', 'broken-wide.c']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('c', `src/${name}`, t, `${name}, ${variant}`);
          assertEachFunction(t, `${name}, ${variant}`);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'c', false);
        }
      });
    }

    it('the C fixture is read by the kernel, and every function of the composition changes it', () => {
      const text = fixture('preparse-c.c');
      expect(tryKernelExtract('src/preparse-c.c', text, 'c'), 'read').not.toBeNull();
      const changed = new Set<string>();
      for (const [name, input, arg] of compositionInputs(text)) {
        const out = referenceStep(name, input, arg);
        if (typeof out === 'string' && out !== input && name !== 'restore_directive_lines' && name !== 'mask_cpp_raw_strings_restore') changed.add(name);
      }
      for (const name of [...C_COMPOSITION, 'mask_cpp_raw_strings', 'blank_cuda_constructs', 'blank_c_named_variadic_define_dots', 'blank_c_unbalanced_conditional_branches']) {
        expect(changed.has(name), name).toBe(true);
      }
    });

    it('the text changes length: va_arg with a space, and blanks counted in code points', () => {
      const va = 'void f(va_list ap) {\n  s = va_arg (ap, const char *);\n  t = va_arg\t(ap, unsigned long);\n}\n';
      expect(kernelHook('c', 'src/a.c', va).length).toBe(va.length - 2);
      expect(kernelHook('c', 'src/a.c', va)).toBe(refHook(va));
      // With a raw string in the file the restore gives the text back untouched.
      const vaRaw = `${va}const char *r = R"(x)";\n`;
      expect(refHook(vaRaw)).toBe(vaRaw);
      expect(getKernel()!.debugPreParse!('c', 'src/a.c', vaRaw)).toBeNull();
      const shift = `/* ${PAIR} */ x = kzalloc_obj(struct foo);`;
      expect(kernelHook('c', 'src/a.c', shift)).toBe(`/* ${PAIR} */ x = kzalloc_obj(s      foo);`);
      const shorter = `/*${PAIR.repeat(8)}*/f(struct a) /* ${PAIR.repeat(3)} */`;
      expect(kernelHook('c', 'src/a.c', shorter).length).toBe(shorter.length - 1);
      const longer = `/*${PAIR.repeat(10)}*/f(struct a)`;
      expect(kernelHook('c', 'src/a.c', longer).length).toBe(longer.length + 6);
      for (const t of [shift, shorter, longer]) expect(kernelHook('c', 'src/a.c', t), t).toBe(refHook(t));
    });

    it('a text whose hook output is not well-formed UTF-16 defers, and the reference reads it', () => {
      const text = `/*${PAIR.repeat(9)}*/ y = f(struct a); R"(${PAIR.repeat(20)})";\n`;
      expect(refHook(text).isWellFormed(), 'the reference writes half of a pair').toBe(false);
      expect(() => getKernel()!.debugPreParse!('c', 'src/ill.c', text)).toThrow(/defer: preparse-ill-formed/);
      const routed = kernelCalls(() => extractFromSource('src/ill.c', text, 'c'));
      expect(routed.calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
      expect(kernelDeferred('src/ill.c', text, 'c')).toBe(true);
      expectSame('ill-formed', routed.value, reference('src/ill.c', text, 'c'));
    });

    it('a comment that ends the line above a return-type macro is no code, in a CRLF file as in an LF one', () => {
      const lf = 'int x; // done\nAPI(int) k(void);\n';
      const crlf = lf.replace(/\n/g, '\r\n');
      expect(refHook(lf)).toBe(lf);
      expect(refHook(crlf)).toBe(crlf);
      expect(kernelHook('c', 'src/a.c', lf)).toBe(lf);
      expect(kernelHook('c', 'src/a.c', crlf)).toBe(crlf);
    });

    it('maskCppCode reused while the text is unchanged gives what a fresh mask gives, at both of its calls', () => {
      // An enum macro (the first call) and a statement macro (the second), nothing between them
      // changing the text, and the same with a pass between that does.
      for (const text of [
        'typedef NS_ENUM(NSInteger, K) { A };\nvoid f(void) {\n  for_each(a) {\n  }\n}\n',
        'typedef NS_ENUM(NSInteger, K) { A };\nstatic int __init f(void) {\n  for_each(a) {\n  }\n}\n',
        'typedef NS_ENUM(NSInteger, K) { A };\nvoid f(void) {\n  FOO #define X\n  for_each(a) {\n  }\n}\n',
      ]) {
        expect(step('pre_parse_c_source_wide', text)).toBe(refHook(text));
        expect(step('pre_parse_c_source_fresh_masks', text)).toBe(refHook(text));
      }
    });

    it('the parse budget is scaled by the text the hook wrote, as the reference scales it', () => {
      const kernel = getKernel() as KernelModule;
      for (const base of [1, 500, 10_000, 15_000, 20_000, 30_000]) {
        for (const length of [0, 1, 99_999, 100_000, 100_001, 199_999, 200_000, 1_000_000, 4_000_000]) {
          expect(kernel.debugScaledParseBudget!(base, length), `${base} ${length}`).toBe(resolveParseBudgetMs(base, length));
        }
      }
      // A text of 100,000 units and more whose hook output is under 100,000: the reference parses it
      // under the base budget (1 ms here, which a parse of that size runs past), where a budget read
      // from the text as written would give it 10,001 ms.
      const call = 'void f(va_list ap) { s = va_arg (ap, const char *); }\n';
      const filler = '/* padding */\n';
      let text = call.repeat(20);
      while (text.length + filler.length < 100_005) text += filler;
      text += ' '.repeat(100_005 - text.length);
      const out = refHook(text);
      expect(text.length).toBeGreaterThanOrEqual(100_000);
      expect(out.length).toBeLessThan(100_000);
      process.env.CODEGRAPH_PARSE_TIMEOUT_MS = '1';
      try {
        const expected = reference('src/budget.c', text, 'c');
        expect(expected.errors.map((e) => e.message)).toEqual(['Parse timed out after 1ms']);
        const viaKernel = tryKernelExtract('src/budget.c', text, 'c');
        expect(viaKernel, 'a timeout is the file\'s result').not.toBeNull();
        expect(JSON.stringify(viaKernel!.errors)).toBe(JSON.stringify(expected.errors));
        // The retry answers from the timeout memo with the same budget.
        expect(JSON.stringify(tryKernelExtract('src/budget.c', text, 'c')!.errors)).toBe(JSON.stringify(expected.errors));
      } finally {
        delete process.env.CODEGRAPH_PARSE_TIMEOUT_MS;
      }
    });

    it('blankCppSpans blanks the text and the mask it is handed the same way (what C++ carries from pass to pass)', () => {
      const r = cPreParseReference().__internals;
      for (const [text, spans] of [
        ['FOO #define X 1\nint a;\n', [[0, 3]]],
        ['A(x) B(y)\r\nC "s" // c\n', [[5, 9], [0, 4], [2, 6]]],
        ['M(a,\n  b) int f;\n', [[0, 9]]],
        ['nothing', []],
      ] as Array<[string, Array<[number, number]>]>) {
        const out = r.blankCppSpans(text, spans, r.maskCppCode(text));
        // The memo now holds the mask blanked the same way, which a fresh mask of `out` need not be.
        const kept = r.maskCppCode(out);
        expect(step('blank_cpp_spans', text, spans.map((x) => x.join(':')).join(',')), text).toEqual([out, kept]);
      }
      expect(r.maskCppCode('    #define X 1\nint a;\n')).not.toBe(step('blank_cpp_spans', 'FOO #define X 1\nint a;\n', '0:3')[1 as never]);
    });

    it('the cheap test passes every text a function of the hook changes', () => {
      for (const [, text] of SHAPES) {
        if (refHook(text) !== text) expect(step('may_change', text, 'c\nsrc/a.c'), text).toBe(true);
      }
      for (const text of ['int a;', 'x = y + z;', '', 'é = 😀;']) {
        expect(step('may_change', text, 'c\nsrc/a.c'), text).toBe(false);
        expect(getKernel()!.debugPreParse!('c', 'src/a.c', text), text).toBeNull();
      }
    });
  });

  // --- 3d. C++ ----------------------------------------------------------------------------

  describe('3d. C++', () => {
    const PAIR = '\u{1F600}';
    /** One shape each: every function of the composition, its patterns' edges, and the reference's faults. */
    const SHAPES: Array<[string, string, string]> = [
      ['raw strings', 'src/a.cpp', 'const char *s = R"x(class FOO_API A {};)x";\nauto t = u8R"(UMETA(x))" LR"--(y)--";\nclass FOO_API B {};\nconst char *u = R"(unterminated\nclass BAR_API C {};\n'],
      ['enum and access macros', 'src/a.cpp', 'typedef NS_ENUM(NSInteger, Kind) {\n  A\n};\nclass X {\n JSON_PRIVATE_UNLESS_TESTED:\n  int a;\n Q_SIGNALS:\n  void s();\n  Q_SLOTS : // c\n  X_PROTECTED:  x\n  AB_PUBLIC  :\r\n  Q_SIGNALSX:\n  A_B::c;\n  A_PUBLIC: \n};\n'],
      ['mid-statement conditionals', 'src/a.cpp', 'basic_json() noexcept\n#ifdef JSON_NO_THREAD_LOCAL\n  : m_okay(false)\n#else\n  : m_okay(true)\n#endif\n{}\ntemplate <typename T>\n#if defined(JSON_HAS_CPP_14)\nconstexpr\n#endif\nauto get();\nRAPIDJSON_DIAG_OFF(padded)\n#if A\nx;\n#endif\nf(a,\n#if A \\\n && B\n b,\n#elif C\n c,\n#endif\n d);\nint a = 1; // done\n#ifdef X\n e;\n#else\n f;\n#endif\n'],
      ['COM interfaces', 'src/a.h', 'interface IFoo : public IUnknown { virtual void f(); };\ninterface IBar { void g(); };\ninterface IBaz { virtual void h(); interface INested : IUnknown { }; };\n// interface ICommented : IUnknown {\nconst char *s = "interface IString : IUnknown {";\n'],
      ['an alias of interface', 'src/a.h', '#define interface struct\ninterface IPlain { void f(); };\n'],
      ['export macros', 'src/a.h', 'class PROTOBUF_EXPORT Any final : public Message {};\nclass ABSL_ATTRIBUTE_WARN_UNUSED\nPROTOBUF_DECLSPEC_EMPTY_BASES RepeatedField final {};\nstruct ALIGN_AS(64U) HandleImpl : public ClockHandle {};\nclass FOO_API BAR {};\nclass FOO_API final : Base {};\nclass FOO_API Bar<T, U> {};\nclass FOO_API Baz<a < b> {};\nclass X_Y Z :: W {};\nclass FOO (((x))) Qux {};\nsubclass FOO Bar {};\n'],
      ['inline and API macros', 'src/a.h', 'FORCEINLINE FString GetName();\nFORCEINLINE_DEBUGGABLE int f();\nx = FORCEINLINE ? a : b;\n_FORCE_INLINE_ int z;\nWINAPIV g();\nENGINE_API virtual void Tick();\nint v = SOME_API;\nA_APIx int y;\nFOO_EXPORT_API int w;\n'],
      ['inline annotations', 'src/a.h', 'enum E { A UMETA(DisplayName="a)"), B UMETA(Hidden) };\nvoid f(UPARAM(ref) int& x);\nusing F UE_DEPRECATED(5.5, "x") = T;\nxUMETA(x) y;\nUMETA (open\n'],
      ['pointer annotations', 'src/a.pb.h', 'const Descriptor* PROTOBUF_NONNULL descriptor();\nAny* PROTOBUF_RESTRICT PROTOBUF_NONNULL other;\nconst FieldDescriptor* PROTOBUF_NULLABLE* PROTOBUF_NONNULL field;\nx = a * MAX_LEN + 1;\nf(flags & FOO_BIT) && ok;\nsizeof(int) * CHAR_BIT * 3;\ny = abc1 * A_B c;\nz = 1.5e3 * A_B c;\nFoo* A_B and c;\nFoo* A_B C_D and;\nFoo& A_B *c;\n'],
      ['trailing attributes', 'src/a.h', 'void Wait() LOCKS_EXCLUDED(mu_) {}\nconst T& unknown_fields() const\n ABSL_ATTRIBUTE_LIFETIME_BOUND {}\n~Any() PROTOBUF_FINAL;\nif (x) FOO;\nint x = (int) MAX_VALUE;\nvoid f() && FOO {}\nvoid g()\n\n FOO {}\nbool operator==(const A&) const FOO_X;\nauto operator()() FOO_X {}\noperator bool() FOO_X;\nFMT_PRAGMA(x) TEST(a, b) {}\nvoid h() FOO_X(a(b(c))) BAR_Y = 0;\n'],
      ['declarator attributes', 'src/a.h', 'port::CondVar cv GUARDED_BY(mu);\nFoo DEFAULT_OPTIONS;\nconst Foo kMAX_SIZE;\ntypedef Foo BAR_T;\nreturn x FOO_X;\nf(a, b FOO_X);\nint offsets[] ABSL_ATTRIBUTE_SECTION_VARIABLE(protodesc_cold) = {};\nFoo* const name A_B;\nint n A_B C_D;\nx == y A_B == 2;\n'],
      // Each run read once: a run from a later macro of one is the rest of it; a macro inside
      // one's arguments starts its own.
      ['runs of trailing macros', 'src/a.h', 'namespace a {\nENTRY(a)\nENTRY(void g() GUARD_X;)\nENTRY(b, (c), ((d)), (((e))), ((((f)))))\nENTRY(void h() const && GUARD_Y {})\r\nENTRY(c) ENTRY(open(\n}\nvoid f()\nRUN_A(1)\nRUN_B\n\nRUN_C(2) {}\nTABLE(XENT(1) XENT(2) XENT(3));\nvoid k() const MAC_A(x) MAC_B(y\n'],
      ['runs of leading and lone macros', 'src/a.h', 'FOO_A\nFOO_B\nstatic int f();\nFOO_C\nFOO_D\nFoo* bar(int);\nBAR_C\nBAR_D\n+ x;\nA_B Any::Impl_::Impl_(int);\nFOO_E\nFOO_F\nFOO_G x;\nFOO_K FOO_L FOO_M [[nodiscard]] int f();\n[[nodiscard]] P_A P_B Ptr<T> Make(int);\nclass Big {\n public:\n  PLAIN_A\n  PLAIN_B\n};\nint y =\nPLAIN_C\nPLAIN_D\nAAA(1) BBB(x, y)\nAAA(2) AAA(3) AAA(4);\nFOO_H\n/* open\nFOO_I\n+ */ b\nint t; a /* b /* c // d\nFOO_J\nint q;\n'],
      ['runs of declarator macros', 'src/a.h', 'int x\nFIELD_A\nFIELD_B GUARDED_BY(mu)\nFOO_A(int y GUARD_Y)\nFIELD_C +\nint z FIELD_B GUARDED_BY(mu) FIELD_C;\nreturn w FOO_A FOO_B(1) FOO_C;\nint v[] A_B(((((x))))) C_D;\nint u A_B(open C_D;\n'],
      ['annotation calls and C leading macros', 'src/a.h', 'UCLASS(Blueprintable)\nclass UThing : public UObject {\n  GENERATED_BODY()\n  UPROPERTY(EditAnywhere, Category = "a)b")\n  float Speed;\n  UFUNCTION()\n  void Fire();\n};\nCJSON_PUBLIC(char *) cJSON_Print(const cJSON *item);\nSEC_ATTR UINT32 LostName(VOID) { return 0; }\n'],
      ['leading attributes', 'src/a.h', 'PROTOBUF_FUTURE_ADD_EARLY_NODISCARD absl::string_view name() const {}\nABSL_ATTRIBUTE_REINITIALIZES void Clear();\n[[nodiscard]] PROTOBUF_NDEBUG_INLINE Ptr<T> Make(int);\nGTEST_API_ std::string JoinAsTuple(int);\nFMT_EXPORT struct foo;\nDWORD_PTR value = 0;\nHANDLE_T Open(int);\nSIZE_T const n = 1;\nFOO_API BAR_T name;\nA_B Any::Impl_::Impl_(int);\nA_B Any::~Any();\nA_B Fooconst * x;\nA_B Foo ::Bar::baz();\nA_B Foo<a<b<c<d>>>> deep;\n'],
      ['lone macros and directives written back', 'src/a.h', '#define FMT_API FMT_VISIBILITY("default")\n#define A \\\n  FOO_API int x;\nFMT_BEGIN_NAMESPACE // c\nclass Q {\n  Q_OBJECT\n};\nFMT_API void f();\nFMT_END_NAMESPACE\n'],
      ['CUDA by content', 'src/a.h', '__global__ void k(float *a) {}\n__device__ __forceinline__ int d(void) { return 0; }\nvoid run(cudaStream_t s) { k<<<dim3{1,1,1}, 256>>>(p); m<<<a; b>>>(q); }\n'],
      ['CUDA by path', 'src/a.cu', 'void run() { k<<<g, b>>>(x); n<<<}{>>>(); }\ntemplate <int N> void t() { k<N><<<1, N>>>(); }\n'],
      ['Metal attributes', 'src/a.metal', 'struct V { float4 position [[position]]; float2 uv [[user(uv)]]; };\nfragment float4 f(V in [[stage_in]], texture2d<float> t [[texture(0), raster_order_group(0)]]) { return a[[]{ return 0; }()]; }\n'],
      ['Metal attributes in a C++ file stay', 'src/a.cpp', 'struct V { float4 position [[position]]; };\n'],
      ['nothing to rewrite', 'src/a.cpp', 'int main() { return 0; }\n'],
      ['empty', 'src/a.cpp', ''],
    ];

    /** The text the reference writes for C++ (its own extractor object). */
    const refHook = (t: string, p: string): string => EXTRACTORS.cpp!.preParse!(t, p);

    /** Each function of the composition alone, on the input the composition gives it (with its memo) and on `t`. */
    function assertEachFunction(t: string, p: string, label: string): void {
      const { steps, result } = cppCompositionInputs(t, p);
      expect(result, `${label}: the reference's copy is the reference`).toBe(refHook(t, p));
      for (const [name, input, arg, memo] of steps) {
        const cases: Array<[string, string]> = [[input, memo]];
        if (input !== t && name !== 'restore_directive_lines' && name !== 'mask_cpp_raw_strings_restore') cases.push([t, '']);
        for (const [text, held] of cases) {
          if (!text.isWellFormed() || !arg.isWellFormed()) continue;
          const want = cppReferenceStep(name, text, arg, held);
          // The kernel's step takes the restores' second text, or a span pass's memo, as its argument.
          const kernelArg = CPP_SPAN_STEPS.has(name) ? held : arg;
          if (!want.text.isWellFormed()) {
            expect(() => step(name, text, kernelArg), `${label}: ${name} defers`).toThrow(/preparse-ill-formed/);
            continue;
          }
          expect(step(name, text, kernelArg), `${label}: ${name}`).toBe(want.text);
          if (CPP_SPAN_STEPS.has(name)) expect(step(`${name}_memo`, text, held), `${label}: ${name}'s memo`).toBe(want.memo);
        }
      }
      const want = refHook(t, p);
      if (want.isWellFormed()) {
        expect(step('pre_parse_cpp_source', t, p), `${label}: bytes`).toBe(want);
        expect(step('pre_parse_cpp_source_wide', t, p), `${label}: units`).toBe(want);
        expect(step('pre_parse_cpp_source_fresh_masks', t, p), `${label}: fresh masks`).toBe(want);
      }
    }

    for (const [name, p, text] of SHAPES) {
      it(`${name}: each function, the hook's text and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          assertHookParity('cpp', p, t, label);
          assertEachFunction(t, p, label);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${path.basename(p)}`, t, 'cpp', false);
        }
      });
    }

    for (const [name, p] of [
      ['preparse-cpp.cpp', 'src/preparse-cpp.cpp'],
      ['preparse-cpp.metal', 'shaders/preparse-cpp.metal'],
      ['preparse-cpp.cu', 'kernels/preparse-cpp.cu'],
      ['torture.cpp', 'src/torture.cpp'],
      ['torture.hpp', 'src/torture.hpp'],
      ['torture-macros-ctors.cpp', 'src/torture-macros-ctors.cpp'],
    ] as const) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('cpp', p, t, `${name}, ${variant}`);
          assertEachFunction(t, p, `${name}, ${variant}`);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${path.basename(p)}`, t, 'cpp', false);
        }
      });
    }

    it('the C++ fixtures are read by the kernel, and every function of the composition changes one', () => {
      const changed = new Set<string>();
      for (const [name, p] of [['preparse-cpp.cpp', 'src/preparse-cpp.cpp'], ['preparse-cpp.metal', 's/preparse-cpp.metal'], ['preparse-cpp.cu', 'k/preparse-cpp.cu']]) {
        const text = fixture(name);
        expect(tryKernelExtract(p, text, 'cpp'), `${name}: read`).not.toBeNull();
        for (const [step, input, arg, memo] of cppCompositionInputs(text, p).steps) {
          const out = cppReferenceStep(step, input, arg, memo).text;
          if (step === 'restore_directive_lines' ? out !== arg : step !== 'mask_cpp_raw_strings_restore' && out !== input) changed.add(step);
        }
      }
      for (const name of [...CPP_COMPOSITION, 'mask_cpp_raw_strings', 'rewrite_foundation_enum_macros', 'rewrite_cpp_access_macros', 'flatten_mid_statement_conditionals', 'blank_metal_attributes', 'blank_cuda_constructs', 'restore_directive_lines']) {
        expect(changed.has(name), name).toBe(true);
      }
    });

    it('multiline annotations keep directives and raw strings aligned', () => {
      for (const [file, input] of splitAnnotations) {
        for (const eol of ['\n', '\r\n']) {
          const text = input.replaceAll('\n', eol);
          for (const t of [text, text + 'auto r = R"(x)";' + eol]) {
            assertHookParity('cpp', file, t, file);
            assertEachFunction(t, file, file);
          }
        }
      }
      for (const [, p, text] of SHAPES) {
        for (const [, make] of VARIANTS) expect(refHook(make(text), p).length, text).toBe(make(text).length);
      }
    });

    it('a raw literal below a directive keeps both surrogate pairs after split launch bounds', () => {
      const text = `__launch_bounds__\n(1) void k();\n#define X R"()"\nR"(bbbb${PAIR}${PAIR})" +\nint z;\n`;
      const out = refHook(text, 'src/ill.cu');
      expect(out).toBe(text.replace('__launch_bounds__', ' '.repeat(17)).replace('(1)', '   '));
      expect(kernelHook('cpp', 'src/ill.cu', text)).toBe(out);
      // This non-ASCII file still defers on its syntax error (the incomplete addition).
      const routed = kernelCalls(() => extractFromSource('src/ill.cu', text, 'cpp'));
      expect(routed.calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
      expect(kernelDeferred('src/ill.cu', text, 'cpp')).toBe(true);
      expectSame('raw literals', routed.value, reference('src/ill.cu', text, 'cpp'));
    });

    it('a comment that ends the line above an #if is no code, in a CRLF file as in an LF one', () => {
      const lf = 'int a = 1; // done\n#ifdef X\nint b;\n#else\nint c;\n#endif\n';
      const crlf = lf.replace(/\n/g, '\r\n');
      expect(refHook(lf, 'src/a.cpp')).toBe(lf);
      expect(refHook(crlf, 'src/a.cpp')).toBe(crlf);
      expect(kernelHook('cpp', 'src/a.cpp', lf)).toBe(lf);
      expect(kernelHook('cpp', 'src/a.cpp', crlf)).toBe(crlf);
    });

    it('a span pass reads the mask the memo holds for its text, and keeps the mask it blanked', () => {
      const r = cppPreParseReference();
      // A carried mask can differ from a fresh one (blankCppSpans blanks the mask as it blanks the
      // text): `FOO` blanked before `#define` leaves a line a fresh mask reads as a directive. Each span
      // pass, handed such a memo, writes what the reference writes with it.
      const text = 'FOO #define X\nint * A_B c;\nvoid f() LOCKS_EXCLUDED(m) {}\nint n GUARDED_BY(m);\nA_B static int g;\nclass E_X Y {};\n';
      const carried: string = (step('blank_cpp_spans', text, '0:3') as string[])[1]!;
      const blanked: string = (step('blank_cpp_spans', text, '0:3') as string[])[0]!;
      r.__memo.set(null);
      expect(carried).not.toBe(r.__internals.maskCppCode(blanked));
      for (const name of CPP_SPAN_STEPS) {
        for (const held of [carried, '']) {
          const want = cppReferenceStep(name, blanked, '', held);
          expect(step(name, blanked, held), `${name} ${held ? 'carried' : 'fresh'}`).toBe(want.text);
          expect(step(`${name}_memo`, blanked, held), `${name}'s memo ${held ? 'carried' : 'fresh'}`).toBe(want.memo);
        }
      }
      // A mask that hides a macro keeps it: the pass reads the mask, not the text.
      expect(step('blank_cpp_pointer_annotation_macros', 'Foo* A_B c;', 'Foo*     c;')).toBe('Foo* A_B c;');
      expect(cppReferenceStep('blank_cpp_pointer_annotation_macros', 'Foo* A_B c;', '', 'Foo*     c;').text).toBe('Foo* A_B c;');
    });

    it('the scanners beside the patterns answer what the reference answers, at the text\'s ends too', () => {
      const i = cppPreParseReference().__internals;
      const cases: Array<[string, string, number]> = [
        ['skip_cpp_angle_args', 'Foo<a<b>> x', 3], ['skip_cpp_angle_args', 'Foo<a->b> x', 3], ['skip_cpp_angle_args', 'Foo<sizeof(a) < 4> x', 3],
        ['skip_cpp_angle_args', 'Foo<a) x', 3], ['skip_cpp_angle_args', `<${'x'.repeat(3998)}>`, 0], ['skip_cpp_angle_args', `<${'x'.repeat(3999)}>`, 0],
        ['closes_parameter_list', 'void f(a)', 8], ['closes_parameter_list', 'if (a)', 5], ['closes_parameter_list', 'FOO(a)', 5], ['closes_parameter_list', '(a)', 2],
        ['closes_parameter_list', 'operator()()', 11], ['closes_parameter_list', 'operator ==(a)', 13], ['closes_parameter_list', '9abc(x)', 6],
        ['closes_parameter_list', `f(${'x'.repeat(3997)})`, 3999], ['closes_parameter_list', `f(${'x'.repeat(3998)})`, 4000], ['closes_parameter_list', `${'x'.repeat(201)}(x)`, 203],
        ['follows_declared_name', 'name', 3], ['follows_declared_name', '>name', 4], ['follows_declared_name', '->name', 5], ['follows_declared_name', 'const name', 9],
        ['follows_declared_name', 'Foo* const name', 14], ['follows_declared_name', 'Foo 9name', 8], ['skip_cpp_space', '  ﻿ x', 0], ['skip_cpp_space', '\u0085x', 0],
      ];
      const fns: Record<string, (t: string, n: number) => unknown> = {
        skip_cpp_angle_args: (t, n) => i.skipCppAngleArgs(t, n), closes_parameter_list: (t, n) => i.closesParameterList(t, n),
        follows_declared_name: (t, n) => i.followsDeclaredName(t, n), skip_cpp_space: (t, n) => i.skipCppSpace(t, n),
      };
      for (const [name, text, n] of cases) expect(step(name, text, String(n)), `${name} ${text.slice(0, 30)} ${n}`).toEqual(fns[name]!(text, n));
    });

    it('the path is lowercased as JavaScript does: no character outside ASCII lowercases into a dialect\'s suffix', () => {
      const intoAscii: number[] = [];
      for (let cp = 0x80; cp <= 0x10ffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const lower = String.fromCodePoint(cp).toLowerCase();
        if ([...lower].some((c) => c.charCodeAt(0) < 0x80)) intoAscii.push(cp);
      }
      expect(intoAscii).toEqual([0x130, 0x212a]);
      for (const p of ['A.METAL', 'a.Cu', 'a.CUH', 'a.metalx', 'a.cux', 'İ.cu', 'a.cİ', 'a.Ku']) {
        const t = 'x [[a]];\nk<<<a, b>>>(x);\n';
        expect(kernelHook('cpp', p, t), p).toBe(refHook(t, p));
      }
    });

    it('split launch bounds keep the parse budget on both sides of 100,000 units', () => {
      const body = 'int f0(int a) { return a + 1; }\n';
      let text = '';
      while (text.length < 99_900) text += body;
      text += `__launch_bounds__\n(1) void k();\n#\n${'x'.repeat(120)};\nint z;\n`;
      const shorter = text.slice(4 * body.length);
      expect(text.length).toBeGreaterThanOrEqual(100_000);
      expect(shorter.length).toBeLessThan(100_000);
      process.env.CODEGRAPH_PARSE_TIMEOUT_MS = '1';
      try {
        for (const t of [text, shorter]) {
          const out = refHook(t, 'src/budget.cu');
          expect(out.length).toBe(t.length);
          expect(kernelHook('cpp', 'src/budget.cu', t)).toBe(out);
          const expected = reference('src/budget.cu', t, 'cpp');
          expect(expected.errors.map((e) => e.message)).toEqual(t === text ? [] : ['Parse timed out after 1ms']);
          const viaKernel = tryKernelExtract('src/budget.cu', t, 'cpp');
          expect(viaKernel).not.toBeNull();
          expect(JSON.stringify(viaKernel!.errors)).toBe(JSON.stringify(expected.errors));
        }
      } finally {
        delete process.env.CODEGRAPH_PARSE_TIMEOUT_MS;
      }
    });

    it('the cheap test passes every text a function of the hook changes', () => {
      for (const [, p, text] of SHAPES) {
        if (refHook(text, p) !== text) expect(step('may_change', text, `cpp\n${p}`), text).toBe(true);
      }
      for (const [p, text] of [['src/a.cpp', 'int a;'], ['src/a.cpp', 'x = y + z;'], ['src/a.cpp', ''], ['src/a.cpp', 'é = 😀;'], ['src/a.cpp', 'x [[a]] <<<'], ['src/a.cu', 'x [[a]]'], ['src/a.metal', 'k<<<a>>>']]) {
        expect(step('may_change', text, `cpp\n${p}`), text).toBe(false);
        expect(getKernel()!.debugPreParse!('cpp', p, text), text).toBeNull();
      }
    });
  });

  // --- 3e. Objective-C -------------------------------------------------------------------

  describe('3e. Objective-C', () => {
    const PAIR = '\u{1F600}';
    const SHIM = '@interface RCT_EXTERN_MODULE(CaptureView, RCTEventEmitter)\nRCT_EXTERN_METHOD(start:(NSString *)name resolver:(RCTPromiseResolveBlock)resolve)\nRCT_EXPORT_VIEW_PROPERTY(isActive, BOOL);\n+ (BOOL)requiresMainQueueSetup { return NO; }\n@end\n';
    /** One shape each: every function of the hook, every way a shim is left as written, the reference's reads at the ends. */
    const SHAPES: Array<[string, string]> = [
      ['a module shim', SHIM],
      ['a remapped module, its head over two lines', '@interface\tRCT_EXTERN_REMAP_MODULE (CameraView,\n  CameraViewManager, RCTViewManager)\n\n// Properties\nRCT_EXPORT_VIEW_PROPERTY(isActive, BOOL) ;\nRCT_REMAP_VIEW_PROPERTY(zoom, zoomFactor, NSNumber)\n_RCT_EXTERN_REMAP_METHOD(a, b:(id)c, NO)\nRCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(value)\n@end\n'],
      ['a macro with a body, and one inside a method', '@interface RCT_EXTERN_MODULE(A, RCTViewManager)\nRCT_CUSTOM_VIEW_PROPERTY(torch, NSString, UIView)\n{\n  view.torch = json;\n}\n- (void)f {\n  RCT_LOG(@"x");\n}\n} } RCT_EXTERN_METHOD(after)\n@end\n'],
      ['words that are no macro', '@interface RCT_EXTERN_MODULE(A, B)\nRCT_ (a)\nRCT_extern(b)\nxRCT_Y(c)\n9RCT_Z(d)\n__RCT_E(e)\nRCT_W\n(f)\nRCT_V\t(g)\t;\n@endx\n@end\n'],
      ['heads that name no class', '@interface RCT_EXTERN_MODULE(1A, B)\nRCT_EXTERN_METHOD(x)\n@end\n@interface RCT_EXTERN_REMAP_MODULE(js Name)\n@end\n@interface RCT_EXTERN_MODULE(Na-me, B)\n@end\n@interface RCT_EXTERN_MODULE()\n@end\n@interface RCT_EXTERN_REMAPX_MODULE(A, B)\n@end\n@interfaceRCT_EXTERN_MODULE(A, B)\n@end\n'],
      ['a shim that does not close, and one whose macro does not', '@interface RCT_EXTERN_MODULE(A, B)\nRCT_EXTERN_METHOD(x)\n@interface RCT_EXTERN_MODULE(C, D)\nRCT_EXTERN_METHOD(y:(id\n@end\n@interface RCT_EXTERN_MODULE(E, F)\nRCT_EXTERN_METHOD(z)\n'],
      ['a head whose parenthesis does not close', '@interface RCT_EXTERN_MODULE(A, B\nRCT_EXTERN_METHOD(x)\n@end\n'],
      ['comments and strings', '// @interface RCT_EXTERN_MODULE(A, B)\n/* @interface RCT_EXTERN_MODULE(C, D) */\nNSString *s = @"@interface RCT_EXTERN_MODULE(E, F)";\n@interface RCT_EXTERN_MODULE(G, H)\nRCT_EXTERN_METHOD(a:(NSString *)b) // )\nRCT_EXTERN_METHOD(c:")") /* @end */\nchar q = \'@\';\n@end\n'],
      ['a literal that does not close, a backslash at a line end', '@interface RCT_EXTERN_MODULE(A, B)\nRCT_EXTERN_METHOD(f:(id)x)\'\n"a\\\n@end"\n@end\n@end\n'],
      ['two shims, one after the other on a line', '@interface RCT_EXTERN_MODULE(A, B)\n@end@interface RCT_EXTERN_MODULE(C, D)\nRCT_EXTERN_METHOD(x)\n@end\n'],
      ['JavaScript spaces in a head', '@interface RCT_EXTERN_MODULE  (﻿A , B)\n@end\n@interface RCT_EXTERN_MODULE\u0085(C, D)\n@end\n'],
      ['characters outside the BMP in and around a shim', `${PAIR}@interface RCT_EXTERN_REMAP_MODULE(${PAIR}${PAIR}, Name, Super)\n${PAIR}RCT_EXTERN_METHOD(${PAIR})${PAIR};${PAIR}\n@end${PAIR}\n@interface RCT_EXTERN_MODULE(${PAIR}, B)\n@end\n`],
      ['a shim and both rewrites shared with C', `#import <Foundation/Foundation.h>\nNS_ASSUME_NONNULL_BEGIN\ntypedef NS_ENUM(NSInteger, Kind) {\n  KindA,\n};\n${SHIM}FOO_BAR RCT_EXTERN_METHOD(y)\nNS_ASSUME_NONNULL_END\n`],
      ['a shim\'s blank that leaves a macro alone on its line', '@interface RCT_EXTERN_MODULE(A, B)\nFOO_BAR RCT_EXTERN_METHOD(x)\n- (void)f {}\n@end\n'],
      ['Foundation enum macros', 'typedef NS_ENUM(NSInteger, Kind) {\n  KindA,\n};\ntypedef CF_OPTIONS(uint32_t, Flags) { F1 = 1 };\nNS_ERROR_ENUM(Domain , Code ) { E1 };\n#define NS_ENUM(a, b) enum b\nNSString *s = @"NS_ENUM(a, b)";\ntypedef NS_ENUM(NSInteger,\nMY_KIND) {\n  A\n};\n'],
      ['lone macros with Objective-C\'s rules', '#import <Foundation/Foundation.h>\nNS_ASSUME_NONNULL_BEGIN\n@interface X : NSObject\n@end\n@implementation X\nOF_SINGLETON_METHODS\n@end\n@implementation Y\n- (void)f {\nOF_UNRECOGNIZED_SELECTOR\n}\n- (void)g { // c\nOF_UNRECOGNIZED_SELECTOR // d\n}\n- (void)h {\n  [self f];\nOF_UNRECOGNIZED_SELECTOR\n}\nint x =\n  SOME_CONST\n  | OTHER;\n@end\nNS_ASSUME_NONNULL_END\n'],
      ['a lone macro before U+2028 is no lone macro', 'x;\nAB_C @end\n'],
      ['runs of lone macros', 'int x;\nPLAIN_A\nPLAIN_B\r\nPLAIN_C\n- (void)f {\nOF_A\nOF_B\n}\nint y =\nPLAIN_D\nPLAIN_E\nFOO_A\n/* open\nFOO_B\n+ */ b\nint t; a /* b /* c // d\nFOO_C\n@end\n'],
      ['nothing to rewrite', '@interface A : NSObject\n- (void)f;\n@end\n'],
      ['RCT_EXTERN_ and nothing else', 'RCT_EXTERN_\n'],
      ['empty', ''],
    ];

    /** The text the reference writes for Objective-C (its own extractor object). */
    const refHook = (t: string): string => EXTRACTORS.objc!.preParse!(t, 'src/A.m');

    /** Every place each of rewriteRctExternShims' functions is asked about in `t`, the kernel's answer against the reference's. */
    function assertShimFunctions(t: string, label: string): void {
      const r = objcPreParseReference();
      expect(r.rewriteRctExternShims(t), `${label}: the reference's copy is the reference`).toBe(rewriteRctExternShims(t));
      const cases: Array<[string, string]> = [['rewrite_rct_extern_shims', '']];
      for (let k = 0; k <= t.length; k++) {
        const c = t[k];
        if (c === '/' || c === '"' || c === "'" || k === t.length) cases.push(['skip_comment_or_literal', String(k)]);
        if (c === '(') {
          cases.push(['closing_paren', String(k)]);
          const close = r.__internals.closingParen(t, k);
          if (close >= 0) {
            cases.push(['class_name_span', `${k + 1},${close}`], ['class_name_span', `${k + 1},${close},remap`], ['scan_shim_body', String(close + 1)]);
          }
        }
        if (c === '@' || c === '\n') cases.push(['scan_shim_body', String(k)]);
      }
      for (const [name, arg] of cases) {
        expect(step(name, t, arg), `${label}: ${name}(${arg})`).toEqual(objcReferenceStep(name, t, arg));
      }
    }

    /** The composition, each function given what the one before it wrote, and the hook on bytes and units. */
    function assertComposition(t: string, label: string): void {
      const c = cPreParseReference();
      const shims = rewriteRctExternShims(t);
      expect(step('rewrite_rct_extern_shims', t), `${label}: the shims`).toBe(shims);
      const enums = c.rewriteFoundationEnumMacros(shims);
      expect(step('rewrite_foundation_enum_macros', shims), `${label}: the enum macros`).toBe(enums);
      const lone = c.blankLoneMacroLines(enums, c.OBJC_LONE_MACROS);
      expect(step('blank_lone_macro_lines', enums, 'objc'), `${label}: the lone macros`).toBe(lone);
      expect(lone, `${label}: the composition is the hook`).toBe(refHook(t));
      expect(lone.length, `${label}: the same length`).toBe(t.length);
      expect(step('pre_parse_objc', t), `${label}: bytes`).toBe(lone);
      expect(step('pre_parse_objc_wide', t), `${label}: units`).toBe(lone);
    }

    for (const [name, text] of SHAPES) {
      it(`${name}: each function, the hook's text and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          assertHookParity('objc', 'src/A.m', t, label);
          assertShimFunctions(t, label);
          assertComposition(t, label);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/A.m`, t, 'objc', false);
        }
      });
    }

    for (const name of ['preparse-objc.m', 'torture.m', 'broken-shapes.m', 'broken-wide.m', 'torture-objc.h']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('objc', `src/${name}`, t, `${name}, ${variant}`);
          assertComposition(t, `${name}, ${variant}`);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'objc', false);
        }
      });
    }

    it('the Objective-C fixture is read by the kernel, and every function of the hook changes it', () => {
      const text = fixture('preparse-objc.m');
      expect(tryKernelExtract('src/preparse-objc.m', text, 'objc'), 'read').not.toBeNull();
      const c = cPreParseReference();
      const shims = rewriteRctExternShims(text);
      const enums = c.rewriteFoundationEnumMacros(shims);
      const lone = c.blankLoneMacroLines(enums, c.OBJC_LONE_MACROS);
      expect(shims, 'the shims').not.toBe(text);
      expect(enums, 'the enum macros').not.toBe(shims);
      expect(lone, 'the lone macros').not.toBe(enums);
      // The two shims that close are read as implementations of their classes.
      const classes = tryKernelExtract('src/preparse-objc.m', text, 'objc')!.nodes.filter((n) => n.kind === 'class').map((n) => n.name);
      expect(classes).toEqual(expect.arrayContaining(['CaptureModule', 'CaptureViewManager']));
      expect(classes).not.toContain('RCT_EXTERN_MODULE');
    });

    it('the hook keeps the length and writes no half of a surrogate pair', () => {
      for (const [, text] of SHAPES) {
        for (const t of [text, `${PAIR}${text}${PAIR}`, text.replace(/\(/g, `(${PAIR}`)]) {
          const out = kernelHook('objc', 'src/A.m', t);
          expect(out, t).toBe(refHook(t));
          expect(out.length, t).toBe(t.length);
          expect(out.isWellFormed(), t).toBe(true);
        }
      }
    });

    it('the cheap test passes every text the hook changes, and passes over a text with no `_`', () => {
      for (const [, text] of SHAPES) {
        for (const [, make] of VARIANTS) {
          const t = make(text);
          if (refHook(t) !== t) expect(step('may_change', t, 'objc\nsrc/A.m'), t).toBe(true);
        }
      }
      for (const text of ['int a;', '', '@interface A\n@end\n', 'é = 😀;', 'int a_b;', 'RCTEXTERN(A)']) {
        expect(step('may_change', text, 'objc\nsrc/A.m'), text).toBe(false);
        expect(getKernel()!.debugPreParse!('objc', 'src/A.m', text), text).toBeNull();
      }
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

  // --- 3f. ArkTS -------------------------------------------------------------------

  describe("3f. ArkTS: TypeScript's hook under its own id", () => {
    const BARREL = 'export type * from "./types.js";\nexport { a } from "./a.js";\n';
    /** One shape each; `read`: the kernel reads it (no deferral) in every variant. */
    const SHAPES: Array<[string, string, string, boolean]> = [
      ['variance', 'src/a.ets', 'export interface Effect<out A, in E> { run(e: E): A; }\nexport function f() { return g(); }\n', true],
      ['export type *, its re-exports read as written', 'src/index.ets', BARREL, true],
      ['a struct with variance', 'src/c.ets', '@Component\nstruct Row<in T> {\n  @State n: number = 0;\n  build() { Text("x").fontSize(1) }\n}\n', true],
      ['Flow under a .js path', 'src/flow.js', '// @flow\nconst a: ?string = f();\ntype T = {| a: number |};\nexport function g() { return h(); }\n', true],
      ['nothing to rewrite', 'src/plain.ets', 'export function f(a: number) { return g(a); }\n', true],
      ['a mention in a comment and a string', 'src/m.ets', '// export type * from "./c"\nconst s = "export type * from \'./s\'";\nclass A { in = 1; out = 2 }\n', true],
      ['the ArkTS rewrite fixture', 'src/preparse-arkts.ets', fixture('preparse-arkts.ets'), true],
      ['the torture fixture', 'src/torture.ets', fixture('torture.ets'), false],
      ['the TypeScript torture fixture', 'src/torture-ts.ets', fixture('torture-ts.ets'), false],
      ['the shapes fixture', 'src/torture-shapes.ets', fixture('torture-shapes.ets'), false],
      ['the broken shapes fixture', 'src/broken-shapes.ets', fixture('broken-shapes.ets'), false],
    ];

    it('the hook is TypeScript\'s, unit for unit, and the whole result is the reference\'s, in every line-end variant', () => {
      for (const [label, filePath, text, read] of SHAPES) {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const name = `${label}, ${variant}`;
          assertHookParity('arkts', filePath, t, name);
          expect(kernelHook('arkts', filePath, t), `${name}: TypeScript's hook`).toBe(kernelHook('typescript', filePath, t));
          expect(step('may_change', t, `arkts\n${filePath}`), `${name}: TypeScript's cheap test`).toBe(step('may_change', t, `typescript\n${filePath}`));
          // A text outside ASCII whose tree has an error defers (policy Ascii).
          assertRouteParity(filePath, t, 'arkts', read && /^[\x00-\x7f]*$/.test(t));
        }
      }
      // The rewrite fixture is changed by every rewrite outside Flow.
      const text = fixture('preparse-arkts.ets');
      expect(hook('arkts', 'src/preparse-arkts.ets', text)).not.toBe(text);
      expect(blanksExportTypeStar(text)).toBe(true);
      expect(blankVarianceAnnotations(text)).not.toBe(text);
    });

    it('the route hands the kernel the source as written, on both entry points, and reads re-exports as written there', () => {
      const direct = kernelCalls(() => tryKernelExtract('src/index.ets', BARREL, 'arkts'));
      expect(direct.calls).toEqual([{ fn: 'extractFileAsWritten', language: 'arkts', content: BARREL }]);
      expect(direct.value!.nodes.filter((n) => n.kind === 'import').map((n) => n.signature)).toEqual([
        'export type * from "./types.js";',
        'export { a } from "./a.js";',
      ]);
      expectSame('arkts barrel', direct.value!, reference('src/index.ets', BARREL, 'arkts'));
      // The fast path takes a barrel: its re-exports are read as written in the kernel.
      const raw = kernelCalls(() => tryKernelExtractRaw('src/index.ets', BARREL, 'arkts'));
      expect(raw.calls).toEqual([{ fn: 'extractFileAsWritten', language: 'arkts', content: BARREL }]);
      expect(raw.value!.requiresWritten, 'ArkTS reads no CommonJS references').toBe(false);
      expectSame('arkts barrel (raw)', decodeExtractBuffers(raw.value!.buffers as KernelBuffers, 'src/index.ets', 'arkts'), reference('src/index.ets', BARREL, 'arkts'));
    });

    it('an older binary hoists ArkTS and restores its re-exports on the decoded path, as before', () => {
      withOlderContract(() => {
        expect(kernelAppliesPreParse('arkts')).toBe(false);
        expect(tryKernelExtractRaw('src/older.ets', BARREL, 'arkts'), 'the fast path steps aside').toBeNull();
        const hoisted = kernelCalls(() => tryKernelExtract('src/older.ets', BARREL, 'arkts'));
        expect(hoisted.calls).toEqual([{ fn: 'extractFile', language: 'arkts', content: hook('arkts', 'src/older.ets', BARREL) }]);
        expectSame('arkts barrel hoisted', hoisted.value!, reference('src/older.ets', BARREL, 'arkts'));
      });
    });

    it('the kill switch and CODEGRAPH_KERNEL_LANGS', () => {
      const text = SHAPES[0]![2];
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelAppliesPreParse('arkts')).toBe(false);
      expect(kernelCalls(() => tryKernelExtract('src/a.ets', text, 'arkts')).calls).toEqual([]);
      delete process.env.CODEGRAPH_KERNEL;
      process.env.CODEGRAPH_KERNEL_LANGS = 'typescript';
      const off = kernelCalls(() => tryKernelExtract('src/a.ets', text, 'arkts'));
      expect(off.value).toBeNull();
      expect(off.calls).toEqual([]);
      process.env.CODEGRAPH_KERNEL_LANGS = 'arkts';
      expect(kernelCalls(() => tryKernelExtract('src/a.ets', text, 'arkts')).calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
    });

    it('a deferred ArkTS file: the kernel is asked once, and the fallback applies the hook itself', () => {
      // A parse error and a character outside ASCII: ArkTS is on policy Ascii.
      const text = 'export interface E<out A> { é: A; }\nexport type * from "./é";\nlet x = ;\n';
      for (const entry of ['tryKernelExtract', 'tryKernelExtractRaw'] as const) {
        const file = `${entry}/src/defer.ets`;
        const first = kernelCalls(() => (entry === 'tryKernelExtract' ? tryKernelExtract : tryKernelExtractRaw)(file, text, 'arkts'));
        expect(first.value, `${entry}: deferred`).toBeNull();
        expect(first.calls.map((c) => c.fn), entry).toEqual(['extractFileAsWritten']);
        expect(takeDeferredPreParse(file, text, 'arkts'), `${entry}: no hoisted text`).toBeNull();
        const routed = kernelCalls(() => extractFromSource(file, text, 'arkts'));
        expect(routed.calls, `${entry}: not asked again`).toEqual([]);
        expectSame(`${entry} fallback`, routed.value, reference(file, text, 'arkts'));
      }
    });
  });

  // --- 3g. The CommonJS references of a whole file ------------------------------------

  describe('3g. the CommonJS references of a whole file (commonJsRequireRefs)', () => {
    const LANGS = ['javascript', 'jsx', 'typescript', 'tsx'] as const;
    const PATHS: Record<(typeof LANGS)[number], string> = { javascript: 'src/r.js', jsx: 'src/r.jsx', typescript: 'src/r.ts', tsx: 'src/r.tsx' };
    /** One shape each of `REQUIRE_CALL`, `LOCAL_SPECIFIER` and `IMPORT_EQUALS`, and of the stripper they read through. */
    const SHAPES: Array<[string, string]> = [
      ['each quote', 'const a = require(\'./a\');\nconst b = require("../b");\nconst c = require(`./c`);\n'],
      ['a template with a hole', 'const d = require(`./${d}`);\nconst e = require(`./e$`);\n'],
      ['packages and project aliases', "require('pkg'); require('@/x'); require('~/y'); require('#z'); require('/abs'); require('@scope/p'); require('lodash/fp');\n"],
      ['spaces and line breaks around it', "require( './sp' );\nrequire\n('./nl');\nrequire\t(\u00a0'./nbsp'\u2028);\nrequire\u0085('./nel');\n"],
      ["a member's, a property's and a name's", "foo.require('./m'); $require('./n'); require.resolve('./o'); _require('./u'); x.\nrequire('./v'); requirex('./w');\n"],
      ['import-equals', "import x = require('./p');\nimport type y = require('./q');\nexport import w = require('./w');\nconst z = require('./r');\nimport x2 =\nrequire('./p2');\n"],
      ['the same specifier twice', "require('./s'); require( './s' ); require(' ./s ');\nrequire(\"./s\");\nimport s = require('./t'); require('./t');\n"],
      ['in a comment, a string and a template', "// require('./c1')\n/* require('./c2') */\nconst s = 'require(\"./c3\")';\nconst t = `require('./c4')`;\n"],
      ['a line of only spaces before it', "   \nrequire('./after-spaces');\n\t \u00a0require('./after-tabs');\n"],
      ['a character outside the BMP before it on its line', "const e = '\u{1F600}'; const f = require('./after-pair');\n"],
      ['dots', "require('.'); require('..'); require('...'); require('.x'); require('..x'); require('./');\n"],
      ['an unclosed string and comment', "const a = require('./a'); 'unclosed\nrequire('./b'); /* never closed\nrequire('./c');\n"],
      ['a lone CR before it', "const a = 1;\rconst b = require('./cr');\n"],
      ['side by side', "require('./a')require('./b');require(require('./c'));\n"],
      ['nothing', 'export function f() { return g(); }\n'],
      ['the word only', 'const requirement = required;\n'],
      ['the CommonJS fixture', fixture('commonjs-requires.js')],
      ['the TypeScript CommonJS fixture', fixture('commonjs-requires.ts')],
    ];

    /**
     * Every entry point against the reference, full objects in emission
     * order: tryKernelExtract; tryKernelExtractRaw with the parse worker's
     * transport and materializeKernelResult; extractFromSource with the route
     * on. `writes`: whether the kernel's buffers hold the references.
     */
    function assertEntryPoints(filePath: string, text: string, language: Language, label: string, writes: boolean): void {
      const expected = reference(filePath, text, language);
      const direct = tryKernelExtract(filePath, text, language);
      if (direct) expectSame(`${label} (tryKernelExtract)`, direct, expected);
      const raw = tryKernelExtractRaw(filePath, text, language);
      if (raw) {
        expect(raw.requiresWritten, `${label}: requiresWritten`).toBe(writes);
        // The transport exactly as parse-worker.ts builds it.
        const transport: ExtractionResult = {
          nodes: [],
          edges: [],
          unresolvedReferences: raw.requiresWritten ? [] : commonJsRequireRefs(filePath, text, language),
          errors: raw.errors,
          durationMs: 0,
          kernelBuffers: raw.buffers,
          kernelCounts: raw.counts,
        };
        expectSame(`${label} (worker transport)`, materializeKernelResult(transport, filePath, language), expected);
      }
      expectSame(`${label} (extractFromSource)`, extractFromSource(filePath, text, language), expected);
    }

    it('the contract says the kernel writes them, for the four languages it reads them for', () => {
      expect(getKernel()!.contractInfo().commonJsRequires).toEqual(['javascript', 'jsx', 'typescript', 'tsx']);
      for (const language of LANGS) expect(kernelWritesCommonJsRequires(language), language).toBe(true);
      for (const language of ['arkts', 'csharp', 'svelte', 'vue', 'c', 'python']) expect(kernelWritesCommonJsRequires(language), language).toBe(false);
      process.env.CODEGRAPH_KERNEL = '0';
      for (const language of LANGS) expect(kernelWritesCommonJsRequires(language), `${language}, kill switch`).toBe(false);
      delete process.env.CODEGRAPH_KERNEL;
      // An older binary: none written, whether it lists the hooks or not.
      withoutCommonJsRequires(() => {
        for (const language of LANGS) expect(kernelWritesCommonJsRequires(language), language).toBe(false);
      });
      withOlderContract(() => {
        for (const language of LANGS) expect(kernelWritesCommonJsRequires(language), language).toBe(false);
      });
      // The parse worker's transport carries none where the kernel wrote them.
      const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'parse-worker.ts'), 'utf8');
      expect(worker).toMatch(/unresolvedReferences: raw\.requiresWritten \? \[\] : commonJsRequireRefs\(filePath!, content!, language\)/);
    });

    it('each shape: the references alone, their first test, and the whole result through every entry point, in every variant', () => {
      for (const [label, text] of SHAPES) {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          for (const language of LANGS) {
            const filePath = PATHS[language];
            const name = `${label}, ${variant}, ${language}`;
            // The references of this text alone (the debug step reads the text it is given).
            expect(JSON.stringify(step('common_js_require_refs', t, `${language}\n${filePath}`)), `${name}: the references`).toBe(
              JSON.stringify(commonJsRequireRefs(filePath, t, language))
            );
            expect(step('includes_require', t), `${name}: the first test`).toBe(t.includes('require'));
            assertEntryPoints(filePath, t, language, name, true);
          }
        }
      }
      // Another language reads none, the kernel's step as the reference.
      for (const language of ['arkts', 'csharp', 'python', 'svelte'] as const) {
        expect(step('common_js_require_refs', SHAPES[0]![1], `${language}\nsrc/x`), language).toEqual([]);
        expect(commonJsRequireRefs('src/x', SHAPES[0]![1], language), language).toEqual([]);
      }
    });

    it('read from the text the reference reads: the hook\'s for TypeScript and TSX, the text as written for JavaScript and JSX', () => {
      // A Flow file whose specifier holds a unit Flow blanks: the reference
      // reads `this.source`, the text TypeScript's hook wrote, so its name is
      // `./a{ b`. The route used to read the text as written (`./a{|b`); a
      // binary that writes the references reads the reference's text.
      const flow = '// @flow\nconst A = require(\'./a{|b\');\nconst B = require("./c...}");\ntype T = {| a: ?string, ... |};\n';
      const names = (r: ExtractionResult) => r.unresolvedReferences.filter((x) => x.referenceKind === 'imports').map((x) => x.referenceName);
      const expected = reference('src/flow.js', flow, 'tsx');
      expect(names(expected)).toEqual(['./a{ b', './c   }']);
      const routed = tryKernelExtract('src/flow.js', flow, 'tsx')!;
      expect(names(routed)).toEqual(['./a{ b', './c   }']);
      expectSame('flow', routed, expected);
      assertEntryPoints('src/flow.js', flow, 'tsx', 'flow', true);
      // The difference that closed: the route's own read, an older binary's.
      withoutCommonJsRequires(() => {
        expect(names(tryKernelExtract('src/flow-older.js', flow, 'tsx')!)).toEqual(['./a{|b', './c...}']);
      });
      // A JavaScript file reads its own words: a stand-in is no specifier's.
      const js = 'const m = require("./m");\nexport const B = () => <div class="b" for="x">{m()}</div>;\n';
      expect(hook('javascript', 'src/j.js', js)).not.toBe(js);
      assertEntryPoints('src/j.js', js, 'javascript', 'a stand-in beside a require', true);
      for (const [filePath, language, text] of [
        ['src/commonjs-flow.js', 'tsx', fixture('commonjs-flow.js')],
        ['src/commonjs-requires.ts', 'typescript', fixture('commonjs-requires.ts')],
        ['src/commonjs-requires.js', 'javascript', fixture('commonjs-requires.js')],
      ] as const) {
        for (const [variant, make] of VARIANTS) assertEntryPoints(filePath, make(text), language, `${filePath}, ${variant}`, true);
      }
    });

    it('an older binary: the route and the transport read them beside the tables, none lost or doubled', () => {
      for (const contract of [withoutCommonJsRequires, withOlderContract]) {
        contract(() => {
          for (const [label, text] of SHAPES) {
            for (const language of LANGS) assertEntryPoints(PATHS[language], text, language, `${label}, ${language}, older`, false);
          }
        });
      }
    });

    it('extractFile (the hoisted entry) writes none; extractFileAsWritten writes them after the walker\'s rows when asked, and none unasked', () => {
      const kernel = getKernel() as KernelModule;
      const text = fixture('commonjs-requires.js');
      const file = (b: KernelBuffers, language: Language) =>
        decodeExtractBuffers(b, 'src/c.js', language).unresolvedReferences.filter((r) => r.fromNodeId === 'file:src/c.js' && r.referenceKind === 'imports' && r.filePath !== undefined);
      for (const language of LANGS) {
        const hoisted = kernel.extractFile('src/c.js', hook(language, 'src/c.js', text), language, BUDGET_MS);
        const applied = kernel.extractFileAsWritten!('src/c.js', text, language, BUDGET_MS, undefined, true);
        // The old call shape (four arguments, an older route's) and an explicit no: none written.
        for (const unasked of [kernel.extractFileAsWritten!('src/c.js', text, language, BUDGET_MS), kernel.extractFileAsWritten!('src/c.js', text, language, BUDGET_MS, undefined, false)]) {
          expect(file(unasked, language), `${language}: unasked`).toEqual([]);
          expect(unasked.refs.equals(hoisted.refs) || language === 'javascript' || language === 'jsx', `${language}: unasked, the hoisted call's rows`).toBe(true);
        }
        expect(file(hoisted, language), language).toEqual([]);
        expect(file(applied, language).map((r) => r.referenceName), language).toEqual(
          commonJsRequireRefs('src/c.js', text, language).map((r) => r.referenceName)
        );
        const a = decodeExtractBuffers(applied, 'src/c.js', language).unresolvedReferences;
        const h = decodeExtractBuffers(hoisted, 'src/c.js', language).unresolvedReferences;
        expect(a.slice(0, h.length), `${language}: the walker's rows first`).toEqual(h);
      }
    });

    it('an older route (four arguments, its own pass beside the tables) stores each reference once', () => {
      // A route built before the kernel wrote them calls extractFileAsWritten with four arguments
      // and appends commonJsRequireRefs(filePath, source, language) itself: with this binary each
      // local require is stored once, as before, whatever the contract says.
      const kernel = getKernel() as KernelModule;
      for (const [label, text] of SHAPES) {
        for (const language of LANGS) {
          const filePath = PATHS[language];
          const result = decodeExtractBuffers(kernel.extractFileAsWritten!(filePath, text, language, BUDGET_MS), filePath, language);
          pushAll(result.unresolvedReferences, commonJsRequireRefs(filePath, text, language));
          const imports = result.unresolvedReferences.filter((r) => r.filePath !== undefined).map((r) => r.referenceName);
          expect(new Set(imports).size, `${label}, ${language}: each once`).toBe(imports.length);
          if (language === 'javascript' || language === 'jsx') expectSame(`${label}, ${language}, older route`, result, reference(filePath, text, language));
        }
      }
    });

    it('the route asks for them exactly when the binary says it writes them', () => {
      const kernel = getKernel() as KernelModule;
      const own = kernel.extractFileAsWritten!;
      const asked: Array<[string, unknown]> = [];
      kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) => {
        asked.push([args[2], args[5]]);
        expect(args[4], 'the fifth argument is the parse budget\'s base').toBe(resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS));
        return own.apply(kernel, args);
      }) as KernelModule['extractFileAsWritten'];
      try {
        for (const language of [...LANGS, 'arkts', 'csharp'] as const) tryKernelExtract(`src/ask.${language}`, 'const a = require("./a");\n', language);
      } finally {
        kernel.extractFileAsWritten = own;
      }
      expect(asked).toEqual([['javascript', true], ['jsx', true], ['typescript', true], ['tsx', true], ['arkts', false], ['csharp', false]]);
    });

    it('a deferred file is the reference\'s, its references once', () => {
      // A parse error and a character outside ASCII: deferred on both entry points.
      for (const language of LANGS) {
        const text = 'const é = require("./e");\nlet x = ;\nrequire("./f");\n';
        for (const entry of ['tryKernelExtract', 'tryKernelExtractRaw'] as const) {
          const file = `${entry}/${PATHS[language]}`;
          expect((entry === 'tryKernelExtract' ? tryKernelExtract : tryKernelExtractRaw)(file, text, language), `${language} ${entry}`).toBeNull();
          const routed = extractFromSource(file, text, language);
          expect(routed.unresolvedReferences.filter((r) => r.referenceKind === 'imports').map((r) => r.referenceName), `${language} ${entry}`).toEqual(['./e', './f']);
          expectSame(`${language} ${entry} fallback`, routed, reference(file, text, language));
        }
      }
    });

    it('a document\'s parts read their own, with any contract', () => {
      const svelte = '<script>\n  const m = require("./m");\n  const n = require(\'./n\');\n</script>\n<p>{g()}</p>\n';
      const check = (): void => {
        const routed = kernelCalls(() => tryKernelExtract('src/R.svelte', svelte, 'svelte'));
        expect(routed.calls.map((c) => c.fn)).toEqual(['extractDocument']);
        expectSame('svelte', routed.value!, reference('src/R.svelte', svelte, 'svelte'));
        expect(commonJsRequireRefs('src/R.svelte', svelte, 'svelte'), 'the route reads none for a document').toEqual([]);
      };
      check();
      withoutCommonJsRequires(check);
    });
  });

  // --- 3m. Objective-C++ ----------------------------------------------------------------

  describe('3m. Objective-C++: a .mm file read whole by the kernel (document kind objcpp)', () => {
    const PAIR = '\u{1F600}';
    const MM = (text: string): ReturnType<ObjcppReference['splitObjcpp']> => objcppReference().splitObjcpp(text);
    /** One shape each: every exit of extractObjcpp, every way an item is found to be C++, every rewrite in one. */
    const SHAPES: Array<[string, string, string]> = [
      // [name, the exit the reference takes, text]
      ['no C++ (the first test)', 'objc', '@interface A : NSObject\n- (void)m;\n@end\n@implementation A\n- (void)m { [self n]; }\n@end\n'],
      ['a reference prototype with no other C++ marker', 'merged', 'int &value();\n'],
      ['a bitwise ampersand alone', 'objc', 'int bits(int n) { return n & 1; }\n'],
      ['an ampersand before a general C++ marker', 'merged', 'int bits(int n) { return n & 1; }\nint *empty() { return nullptr; }\n'],
      ['the first test passes and no item names anything', 'objc', 'using namespace std;\nclass Forward;\n@interface A\n@end\n'],
      ['a block keyword inside a body', 'objc', 'void f() { int x{1}; @interface A\n@end\n}\n'],
      ['nothing C++ kept', 'objc', 'auto x = [](int a) { return a; };\nint y;\n'],
      ['a C++ class and an Objective-C class', 'merged', 'namespace engine {\nclass Counter {\n public:\n  int increment() { return ++value_; }\n private:\n  int value_;\n};\n}\n@interface Bridge : NSObject\n@end\n'],
      ['a C++ function with no send', 'merged', 'template <typename T> T f(T x) { return x; }\n'],
      ['sends in C++ functions, nested, in a lambda and a block', 'merged', 'int C::f(id o) {\n  [o run:[[A alloc] init]];\n  auto g = [&](int x) { return [o value:x]; };\n  dispatch_async(q, ^{ [o done]; });\n  return 0;\n}\n'],
      ['a misread item read again as Objective-C', 'merged', 'int f() { return nullptr; } - (void)m { }\nint g() { return nullptr; }\n'],
      ['the second split names nothing', 'objc', '}\n[[A alloc] init] != C::~C() { } - (void)m { }\nvirtual\n'],
      ['#if groups around items and inside one', 'merged', '#if A\nint p() { return static_cast<int>(1); }\n#else\nint p() { return static_cast<int>(2); }\n#endif\nint q(int x) {\n#if DEBUG\n  return [o a:x];\n#else\n  return x;\n#endif\n}\n'],
      ['literals, selectors, blocks, qualifiers, typeof and for-in in a C++ item', 'merged', 'void C::m(NSArray *list) {\n  __weak typeof(self) weakSelf = self;\n  NSDictionary *d = @{@"a": @1, @"b": @[@2, @(x)]};\n  SEL s = @selector(a:b:);\n  for (id x in list) { [x run]; }\n  @autoreleasepool { f(); }\n  @synchronized(self) { g(); }\n  int (^add)(int, int) = ^int(int a, int b) { return a + b; };\n  NSString *t = (__bridge NSString *)r;\n}\n'],
      ['raw strings, digit separators, operators, a constructor and a try block', 'merged', 'static const char *r = R"x(a ) "b" {)x";\nconstexpr int k = 1\'000;\nstruct S { S() : a_{1}, b_(2) {} S& operator<<(int x) { return *this; } bool operator()() const { return true; } int a_, b_; };\nint t() try { return 1; } catch (...) { return 0; }\n'],
      ['namespaces, linkage blocks and a forward declaration', 'merged', 'namespace a {\nnamespace {\nint hidden() { return nullptr != 0; }\n}\n}\nextern "C" {\nint c_entry(int x);\n}\nextern "C" int c_def(void) { return a::hidden(); }\nclass Later;\n'],
      ['characters outside the BMP in and around C++ items', 'merged', `${PAIR}\nint ${PAIR}f() { return [${PAIR}a ${PAIR}b:@"${PAIR}"]; }\nnamespace ${PAIR} {\nclass ${PAIR}C { int ${PAIR}x; };\n}\n${PAIR}`],
      ['comments that end an item\'s line, and a lone macro', 'merged', 'NS_ASSUME_NONNULL_BEGIN\nint a() { return nullptr; } // a\'s\n/* b */ int b() { return nullptr; }\nNS_ASSUME_NONNULL_END\n'],
      ['an edit past its item\'s end: the C++ text a unit longer than the file', 'merged', 'namespace a::^{ int x; }\nint f() { return nullptr; }\n'],
      ['a $ in names, operator with a space, a lone >{, a raw delimiter of 16 units', 'merged', 'int $f(int a$b) { return g(vector<int>{a$b}); }\nstruct O { bool operator (int x) const { return x; } };\nconst char *r = R"abcdefghijklmnop(x)abcdefghijklmnop";\n'],
      ['a bracket closed in two branches: the frame shared', 'merged', 'int f() { return [a\n#if A\n b];\n#else\n ];\n#endif\n}\nint g() { x = [p\n#if B\n q]\n#else\n r s]\n#endif\n; return nullptr; }\n'],
      ['comments between a keyword and what the scan reads after it', 'merged', 'class /* c */ Foo { int a; };\nauto /* c */ x = new /* c */ T(1);\nint f() { try /* c */ { [a /* c */ b]; } catch /* c */ (...) { } return 0; }\n'],
      ['empty', 'objc', ''],
    ];

    /** The reference's reads of `text` at `filePath`, in order, and its result: extractObjcpp's runs with the kernel off. */
    function referenceReads(filePath: string, text: string): { runs: Array<{ language: string; text: string }>; result: ExtractionResult } {
      const runs: Array<{ language: string; text: string }> = [];
      process.env.CODEGRAPH_KERNEL = '0';
      try {
        const r = objcppReference().extractObjcpp(filePath, text, (t, language) => {
          runs.push({ language, text: t });
          return new TreeSitterExtractor(filePath, t, language).extract();
        });
        if (r !== null) return { runs, result: r };
        runs.push({ language: 'objc', text });
        return { runs, result: new TreeSitterExtractor(filePath, text, 'objc').extract() };
      } finally {
        delete process.env.CODEGRAPH_KERNEL;
      }
    }

    /** The split and each of its functions alone, at every place the text asks them about, against the reference's. */
    function assertSplitFunctions(t: string, label: string): void {
      const r = objcppReference();
      const want = r.splitObjcpp(t);
      expect(want === null ? null : JSON.stringify(want), `${label}: the reference's copy is the reference`).toBe(
        splitObjcpp(t) === null ? null : JSON.stringify(splitObjcpp(t))
      );
      expect(step('split_objcpp', t), `${label}: split_objcpp`).toEqual(want);
      if (/^[\x00-\x7f]*$/.test(t)) expect(step('split_objcpp_bytes', t), `${label}: split_objcpp on bytes`).toEqual(want);
      const maySplit = r.splitHint(t) !== 'none';
      expect(step('may_split', t), `${label}: the first test`).toBe(maySplit);
      expect(step('may_split_bytes', t), `${label}: the first test on bytes`).toBe(maySplit);
      for (let k = 0; k < t.length; k++) {
        const c = t[k];
        if (c === '#') {
          expect(step('directive_end', t, String(k)), `${label}: directive_end(${k})`).toBe(r.directiveEnd(t, k));
          expect(step('directive_name', t, String(k)), `${label}: directive_name(${k})`).toBe(r.directiveName(t, k));
        }
        if (c === '(' || c === '[' || c === '{') {
          const open = t.charCodeAt(k);
          const close = open === 40 ? 41 : open === 91 ? 93 : 125;
          expect(step('group_end', t, `${k} ${open} ${close}`), `${label}: group_end(${k})`).toBe(r.groupEnd(t, k, open, close));
        }
        if (t.startsWith('operator', k)) {
          expect(step('operator_name', t, String(k + 8)), `${label}: operator_name(${k})`).toBe(r.OPERATOR_NAME.test(t.slice(k + 8, k + 8 + 64)));
        }
      }
      if (want) {
        for (const [a, b] of want.spans) expect(step('placeholder', t.slice(a, b)), `${label}: placeholder(${a}, ${b})`).toBe(r.placeholder(t.slice(a, b)));
        const items = want.items.map((i) => `${i.start} ${i.end}`).join(',');
        expect(step('without_objcpp_items', t, items), `${label}: without_objcpp_items`).toBe(r.withoutObjcppItems(t, want.items));
        // The second split, each item left to Objective-C in turn.
        for (const item of want.items.slice(0, 4)) {
          expect(step('split_objcpp', t, String(item.start)), `${label}: split_objcpp without ${item.start}`).toEqual(r.splitObjcpp(t, new Set([item.start])));
        }
      }
    }

    /**
     * The reads, in order, and the whole result: the document through the route against the
     * reference. A text outside ASCII whose C++ read has a tree with an error is deferred by
     * the C++ walker (policy Ascii), and so the document: then the reads made are the
     * reference's first ones, and the route's fallback reads the file as the reference does.
     */
    function assertDocument(filePath: string, t: string, label: string, exit?: string): ExtractionResult | null {
      const { runs, result } = referenceReads(filePath, t);
      const kernelRuns = JSON.parse(getKernel()!.debugDocument!('objcppRuns', t, filePath)) as { runs: typeof runs; error: string | null };
      if (kernelRuns.error !== null) {
        expect(kernelRuns.error, `${label}: deferred by its C++ read`).toMatch(/^defer: part-deferred: an Objective-C\+\+ file's cpp part deferred \(parse tree contains errors/);
        expect(/^[\x00-\x7f]*$/.test(t), `${label}: deferred only outside ASCII`).toBe(false);
        expect(kernelRuns.runs, `${label}: the reads made, in order`).toEqual(runs.slice(0, kernelRuns.runs.length));
        expect(tryKernelExtract(filePath, t, 'objc', 'objcpp'), `${label}: the document defers`).toBeNull();
        expectSame(`${label} (extractFromSource, the fallback)`, extractFromSource(filePath, t, 'objc'), reference(filePath, t, 'objc'));
        return null;
      }
      expect(kernelRuns.runs, `${label}: the reads, in order`).toEqual(runs);
      if (exit === 'objc') expect(runs.map((r) => r.language), `${label}: read as Objective-C`).toEqual(runs.length === 1 ? ['objc'] : [...runs.slice(0, -1).map((r) => r.language), 'objc']);
      if (exit === 'merged') expect(runs[runs.length - 1]!.text, `${label}: merged, not read whole`).not.toBe(t);
      const routed = kernelCalls(() => tryKernelExtract(filePath, t, 'objc', 'objcpp'));
      expect(routed.calls.map((c) => `${c.fn} ${c.language}`), label).toEqual(['extractDocument objc']);
      expect(routed.calls[0]!.content === t, `${label}: the file as written`).toBe(true);
      expectSame(label, routed.value!, result);
      expectSame(`${label} (extractFromSource)`, extractFromSource(filePath, t, 'objc'), reference(filePath, t, 'objc'));
      return routed.value!;
    }

    /** The merge alone: the reference's extractObjcpp given the kernel's own reads, against the kernel's document. */
    function assertMerge(filePath: string, t: string, label: string): void {
      const kernel = getKernel() as KernelModule;
      const kernelRun = (text: string, language: Language): ExtractionResult =>
        decodeExtractBuffers(kernel.extractFileAsWritten!(filePath, text, language, BUDGET_MS), filePath, language);
      const merged = objcppReference().extractObjcpp(filePath, t, kernelRun) ?? kernelRun(t, 'objc');
      const doc = decodeExtractBuffers(kernel.extractDocument!(filePath, t, 'objcpp', 'objc', BUDGET_MS), filePath, 'objc');
      expectSame(`${label}: the merge alone`, doc, merged);
    }

    it('the contract lists the kind; the route names it for a .mm file of objc, and for no other file', () => {
      const info = getKernel()!.contractInfo();
      expect(info.documents).toContain('objcpp');
      // No language is added to the hooks' list: the document reads its parts with C++'s and Objective-C's.
      expect(info.preParse).not.toContain('objcpp');
      const text = fixture('torture-objcpp.mm');
      // extractFromSource names the kind for a `.mm` file read as Objective-C.
      const routed = kernelCalls(() => extractFromSource('src/torture-objcpp.mm', text, 'objc'));
      expect(routed.calls.map((c) => `${c.fn} ${c.language}`)).toEqual(['extractDocument objc']);
      expectSame('routed', routed.value, reference('src/torture-objcpp.mm', text, 'objc'));
      // A call without the kind is a language's: an `.mm` file's part, or an Objective-C `.m` file.
      const part = kernelCalls(() => tryKernelExtract('src/torture-objcpp.mm', text, 'objc'));
      expect(part.calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
      const m = kernelCalls(() => extractFromSource('src/torture-objcpp.m', text, 'objc'));
      expect(m.calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
      // A `.mm` file given another language is that language's (a project mapping).
      const asCpp = kernelCalls(() => extractFromSource('src/torture-objcpp.mm', text, 'cpp'));
      expect(asCpp.calls.map((c) => c.fn)).toEqual(['extractFileAsWritten']);
      // The kind in another language is refused, not guessed.
      expect(() => (getKernel() as KernelModule).extractDocument!('a.mm', text, 'objcpp', 'cpp', BUDGET_MS)).toThrow(/reads no document of kind objcpp in a cpp file/);
    });

    for (const [name, exit, text] of SHAPES) {
      it(`${name}: the split, each function, the reads and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          const filePath = `src/${variant.replace(/\W/g, '')}/Shape.mm`;
          assertSplitFunctions(t, label);
          if (assertDocument(filePath, t, label, variant === 'as written' ? exit : undefined)) assertMerge(filePath, t, label);
        }
      });
    }

    for (const name of ['torture-objcpp.mm', 'torture-plain.mm', 'broken-impl.mm', 'objcpp-shapes.mm']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const filePath = `src/${variant.replace(/\W/g, '')}/${name}`;
          assertSplitFunctions(t, `${name}, ${variant}`);
          if (assertDocument(filePath, t, `${name}, ${variant}`)) assertMerge(filePath, t, `${name}, ${variant}`);
        }
      });
    }

    it('an edit past its item\'s end writes a C++ text a unit longer than the file, as the reference does', () => {
      const text = 'namespace a::^{ int x; }\nint f() { return nullptr; }\n';
      const parts = MM(text)!;
      expect(parts.cpp.length).toBe(text.length + 1);
      expect(step('split_objcpp', text)).toEqual(parts);
    });

    it('the shapes fixture holds every rewrite and its C++ symbols are C++\'s', () => {
      const text = fixture('objcpp-shapes.mm');
      const parts = MM(text)!;
      expect(parts.sends, 'it has sends').not.toBeNull();
      const result = tryKernelExtract('src/objcpp-shapes.mm', text, 'objc', 'objcpp')!;
      const lang = (name: string) => result.nodes.find((n) => n.name === name)?.language;
      expect(lang('Engine')).toBe('cpp');
      expect(lang('twice')).toBe('cpp');
      expect(lang('Bridge')).toBe('objc');
      expect(lang('cOnly'), 'a function of plain C stays Objective-C\'s').toBe('objc');
      // A send in a C++ method is the Objective-C language's, from the method.
      const report = result.nodes.find((n) => n.name === 'report')!;
      const sends = result.unresolvedReferences.filter((r) => r.fromNodeId === report.id && r.language === 'objc');
      expect(sends.length).toBeGreaterThan(0);
      expect(sends.every((r) => r.filePath === 'src/objcpp-shapes.mm')).toBe(true);
      // The C++ references carry their language and the file's path; one file node.
      expect(result.unresolvedReferences.some((r) => r.language === 'cpp' && r.filePath === 'src/objcpp-shapes.mm')).toBe(true);
      expect(result.nodes.filter((n) => n.kind === 'file')).toHaveLength(1);
      expect(result.errors).toEqual([]);
    });

    it("the merge alone, given its reads' results: the reference's extractObjcpp given the same, results no walker gives among them", () => {
      const kernel = getKernel() as KernelModule;
      const filePath = 'src/M.mm';
      const read = (text: string, language: Language): KernelBuffers => kernel.extractFileAsWritten!(filePath, text, language, BUDGET_MS);
      /** Both merges given the results of `reads` in order: the reference's `run` and the kernel's reads take the next one. */
      const assertGiven = (label: string, source: string, reads: Array<[string, Language]>): ExtractionResult => {
        const results = reads.map(([t, l]) => read(t, l));
        let k = 0;
        const next = (language: Language): ExtractionResult => {
          expect(k < results.length, `${label}: a read the case gives no result for`).toBe(true);
          expect(reads[k]![1], `${label}: read ${k}'s language`).toBe(language);
          return decodeExtractBuffers(results[k++]!, filePath, language);
        };
        const want = objcppReference().extractObjcpp(filePath, source, (_t, language) => next(language)) ?? next('objc');
        expect(k, `${label}: every result read`).toBe(results.length);
        const got = decodeExtractBuffers(kernel.debugObjcppReads!(filePath, source, results), filePath, 'objc');
        expectSame(label, got, want);
        return got;
      };
      const source = 'int f() { [a b]; return nullptr; }\n';
      const parts = MM(source)!;
      const objcText = objcppReference().withoutObjcppItems(source, parts.items);
      // The real reads, given.
      assertGiven('the real reads', source, [[parts.cpp, 'cpp'], [objcText, 'objc'], [parts.sends!, 'objc']]);
      // A function that starts where a send does: its interval opens one unit before it (`start - 1`), so the send is its.
      const sent = decodeExtractBuffers(read(parts.sends!, 'objc'), filePath, 'objc').unresolvedReferences;
      const at = sent[0]!.column;
      const body = parts.items[0]!.bodyEnd;
      const fake = `${' '.repeat(at)}void g(){${' '.repeat(body - at - 10)}}\n`;
      const merged = assertGiven('a function from where a send starts', source, [[fake, 'cpp'], [objcText, 'objc'], [parts.sends!, 'objc']]);
      const g = merged.nodes.find((n) => n.name === 'g');
      expect(g, 'the C++ read placed g').toBeDefined();
      expect(merged.unresolvedReferences.filter((r) => r.language === 'objc').map((r) => r.fromNodeId)).toContain(g!.id);
      // Misread twice, and placed outside every item on the second read: the Objective-C reading of the file.
      const two = 'int a() { return nullptr; }\nint b() { return nullptr; }\n';
      const misreadA = 'int a() { return nullptr;}\nint b() { return nullptr; }\n';
      const misreadB = `${' '.repeat(27)}\nint b() { return nullptr;}\n`;
      assertGiven('still misread', two, [[misreadA, 'cpp'], [misreadB, 'cpp'], [two, 'objc']]);
      assertGiven('the second read outside every item', two, [[misreadA, 'cpp'], ['\n\n\nint g() { return 0; }\n', 'cpp'], [two, 'objc']]);
      assertGiven('a symbol outside every item', 'int a() { return nullptr; }\n@interface A\n@end\nint b() { return nullptr; }\n', [['\nint g() { return 0; }\n', 'cpp'], ['int a() { return nullptr; }\n@interface A\n@end\nint b() { return nullptr; }\n', 'objc']]);
      assertGiven('a C++ read with no symbol', two, [['', 'cpp'], [two, 'objc']]);
    });

    it('checkCppPass alone, given a C++ result: every answer, the two that give null among them', () => {
      const r = objcppReference();
      const text = 'int a() { return nullptr; }\n// gap\nint b() { return nullptr; }\nint c;\n';
      const parts = r.splitObjcpp(text)!;
      const starts = r.lineStartsOf(text);
      const offsetOf = (line: number, column: number): number => (starts[line - 1] ?? text.length) + column;
      const node = (kind: string, sl: number, sc: number, el: number, ec: number) => ({ kind, startLine: sl, startColumn: sc, endLine: el, endColumn: ec });
      const cases: Array<[string, Array<ReturnType<typeof node>>, string[]]> = [
        ['read as written', [node('file', 1, 0, 4, 0), node('function', 1, 0, 1, 27), node('function', 3, 0, 3, 27), node('variable', 4, 0, 4, 6)], []],
        ['a function ending past its item', [node('function', 1, 0, 3, 5), node('function', 3, 0, 3, 27)], []],
        ['a function ending before its body', [node('function', 1, 0, 1, 20), node('variable', 3, 4, 3, 6)], []],
        ['a body with no function', [node('variable', 1, 4, 1, 5)], []],
        ['a symbol in the gap between items: null', [node('function', 2, 0, 2, 5)], []],
        ['a symbol before every item: null', [node('variable', 0, 0, 0, 1)], []],
        ['a symbol past the end: null', [node('variable', 9, 0, 9, 1)], []],
        ['an error of severity error: null', [node('function', 1, 0, 1, 27)], ['error']],
        ['a warning', [node('function', 1, 0, 1, 27)], ['warning']],
        ['a method ends it too', [node('method', 1, 0, 1, 27), node('function', 1, 4, 1, 9)], []],
      ];
      for (const [label, nodes, severities] of cases) {
        const cpp = { nodes, edges: [], unresolvedReferences: [], errors: severities.map((severity) => ({ message: 'x', severity })), durationMs: 0 } as unknown as ExtractionResult;
        const want = r.checkCppPass(cpp, parts, offsetOf);
        const arg = [`severities ${severities.join(' ')}`, ...nodes.map((n) => `${n.kind} ${n.startLine} ${n.startColumn} ${n.endLine} ${n.endColumn}`)].join('\n');
        expect(step('check_cpp_pass', text, arg), label).toEqual(want === null ? null : { misread: [...want.misread].sort((a, b) => a - b), found: [...want.found] });
      }
      expect(step('check_cpp_pass', text, `exclude ${parts.items[0]!.start}\nfunction 3 0 3 27`)).toEqual(
        (() => {
          const p2 = r.splitObjcpp(text, new Set([parts.items[0]!.start]))!;
          const w = r.checkCppPass({ nodes: [node('function', 3, 0, 3, 27)], errors: [] } as unknown as ExtractionResult, p2, offsetOf)!;
          return { misread: [...w.misread], found: [...w.found] };
        })()
      );
      // lineStartsOf and lastStartingBefore at every offset, past the ends too.
      for (const t of [text, '', '\n', 'a\r\nb\n\nc', `${PAIR}\n${PAIR}`]) {
        for (let k = -1; k <= t.length + 1; k++) {
          const ls = r.lineStartsOf(t);
          expect(step('line_of', t, String(k)), `${JSON.stringify(t)} at ${k}`).toEqual([r.lastStartingBefore(ls, k), ls]);
        }
      }
    });

    it('a part that defers, a part past the budget: the document defers, and the reference reads the file, its parts through the kernel', () => {
      const kernel = getKernel() as KernelModule;
      // A C++ part with a parse error and a character outside ASCII: C++ is on policy Ascii.
      const wide = 'int f() { auto é = ; return nullptr; }\n@interface A\n@end\n';
      expect(() => kernel.extractDocument!('src/Wide.mm', wide, 'objcpp', 'objc', BUDGET_MS)).toThrow(/^defer: part-deferred: an Objective-C\+\+ file's cpp part deferred/);
      for (const entry of ['tryKernelExtract', 'tryKernelExtractRaw'] as const) {
        const file = `${entry}/src/Wide.mm`;
        const first = kernelCalls(() => (entry === 'tryKernelExtract' ? tryKernelExtract(file, wide, 'objc', 'objcpp') : tryKernelExtractRaw(file, wide, 'objc', 'objcpp')));
        expect(first.value, entry).toBeNull();
        expect(kernelDeferred(file, wide, 'objc', 'objcpp'), `${entry}: remembered as the document`).toBe(true);
        expect(kernelDeferred(file, wide, 'objc'), `${entry}: not as the file's language`).toBe(false);
        // The fallback: extractObjcpp, its parts through the kernel one by one (the C++ part defers, to the wasm walker).
        const routed = kernelCalls(() => extractFromSource(file, wide, 'objc'));
        expect(routed.calls.map((c) => `${c.fn} ${c.language}`), entry).toEqual(['extractFileAsWritten cpp', 'extractFileAsWritten objc']);
        expectSame(`${entry} fallback`, routed.value, reference(file, wide, 'objc'));
      }
      // A parse past the document's budget: a deferral (`part-timeout`), never the document's timeout.
      // (A budget of 0 is seen at the parse's first report of progress: a text long enough to make one.)
      const text = fixture('torture-objcpp.mm').repeat(200);
      expect(() => kernel.extractDocument!('src/Slow.mm', text, 'objcpp', 'objc', 0)).toThrow(/^defer: part-timeout: /);
      expect(() => kernel.extractDocument!('src/Slow.mm', '@interface A\n- (void)m;\n@end\n'.repeat(20_000), 'objcpp', 'objc', 0)).toThrow(/^defer: part-timeout: /);
      const own = kernel.extractDocument!;
      kernel.extractDocument = ((p: string, c: string, k: string, l: string) => own.call(kernel, p, c, k, l, 0)) as KernelModule['extractDocument'];
      try {
        const routed = kernelCalls(() => extractFromSource('src/Slow.mm', text, 'objc'));
        expect(routed.calls.map((c) => c.fn)).toEqual(['extractDocument', 'extractFileAsWritten', 'extractFileAsWritten', 'extractFileAsWritten']);
        expectSame('timeout fallback', routed.value, reference('src/Slow.mm', text, 'objc'));
      } finally {
        kernel.extractDocument = own;
      }
    });

    it('a binary that reads no objcpp document: each part one by one, as before; and the binary refuses the kind', () => {
      const kernel = getKernel() as KernelModule;
      const contractInfo = kernel.contractInfo;
      const extractDocument = kernel.extractDocument!;
      // The binary as one built before this: no `objcpp` in its list, and it refuses the kind.
      kernel.contractInfo = () => {
        const info = contractInfo.call(kernel);
        info.documents = (info.documents ?? []).filter((d) => d !== 'objcpp');
        return info;
      };
      kernel.extractDocument = ((p: string, c: string, k: string, l: string, b?: number) => {
        if (k === 'objcpp') throw new Error(`the kernel reads no document of kind ${k} in a ${l} file`);
        return extractDocument.call(kernel, p, c, k, l, b);
      }) as KernelModule['extractDocument'];
      resetKernelForTests();
      try {
        expect(getKernel(), 'the patched binary loads').toBe(kernel);
        for (const name of ['torture-objcpp.mm', 'torture-plain.mm', 'objcpp-shapes.mm']) {
          const text = fixture(name);
          const routed = kernelCalls(() => extractFromSource(`src/old/${name}`, text, 'objc'));
          expect(routed.calls.every((c) => c.fn === 'extractFileAsWritten'), name).toBe(true);
          expect(routed.calls.length, name).toBeGreaterThan(0);
          expectSame(name, routed.value, reference(`src/old/${name}`, text, 'objc'));
          expect(tryKernelExtractRaw(`src/old/${name}`, text, 'objc', 'objcpp'), `${name}: no fast path as a document`).toBeNull();
        }
      } finally {
        kernel.contractInfo = contractInfo;
        kernel.extractDocument = extractDocument;
        resetKernelForTests();
      }
    });

    it('a route that names no kind (an older one) with this binary: its reads give the result it gave', () => {
      // An older route reads an `.mm` file with extractObjcpp, each read through tryKernelExtract by the
      // file's path and the read's language: the binary answers those as before (no document is read).
      for (const name of ['torture-objcpp.mm', 'objcpp-shapes.mm', 'broken-impl.mm']) {
        const text = fixture(name);
        const filePath = `src/older/${name}`;
        const reads = kernelCalls(() =>
          objcppReference().extractObjcpp(filePath, text, (t, language) => tryKernelExtract(filePath, t, language) ?? new TreeSitterExtractor(filePath, t, language).extract())
        );
        expect(reads.calls.every((c) => c.fn === 'extractFileAsWritten'), name).toBe(true);
        const whole = reads.value ?? tryKernelExtract(filePath, text, 'objc')!;
        expectSame(name, whole, reference(filePath, text, 'objc'));
      }
    });

    it("the parse worker's fast path takes a .mm file as a document, and its transport decodes it to the reference's", () => {
      const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'parse-worker.ts'), 'utf8');
      expect(worker).toMatch(/tryKernelExtractRaw\(filePath!, content!, language, objcpp \? 'objcpp' : undefined\)/);
      for (const name of ['torture-objcpp.mm', 'torture-plain.mm', 'objcpp-shapes.mm']) {
        const text = fixture(name);
        const filePath = `src/raw/${name}`;
        const raw = kernelCalls(() => tryKernelExtractRaw(filePath, text, 'objc', 'objcpp'));
        expect(raw.calls.map((c) => c.fn), name).toEqual(['extractDocument']);
        expect(raw.value!.requiresWritten).toBe(false);
        const carried: ExtractionResult = { nodes: [], edges: [], unresolvedReferences: [], errors: raw.value!.errors, durationMs: 0, kernelBuffers: raw.value!.buffers };
        expectSame(`${name} materialized`, materializeKernelResult(carried, filePath, 'objc'), reference(filePath, text, 'objc'));
        expectSame(`${name} decoded`, decodeExtractBuffers(raw.value!.buffers as KernelBuffers, filePath, 'objc'), reference(filePath, text, 'objc'));
      }
    });

    it('the kill switch and CODEGRAPH_KERNEL_LANGS: objc routes the document, cpp alone does not', () => {
      const text = fixture('torture-objcpp.mm');
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelCalls(() => extractFromSource('src/k/a.mm', text, 'objc')).calls).toEqual([]);
      delete process.env.CODEGRAPH_KERNEL;
      process.env.CODEGRAPH_KERNEL_LANGS = 'objc';
      expect(kernelCalls(() => extractFromSource('src/k/b.mm', text, 'objc')).calls.map((c) => c.fn)).toEqual(['extractDocument']);
      // Only C++ routed: no document; the C++ part through the kernel, the rest the wasm walker's.
      process.env.CODEGRAPH_KERNEL_LANGS = 'cpp';
      const cppOnly = kernelCalls(() => extractFromSource('src/k/c.mm', text, 'objc'));
      expect(cppOnly.calls.map((c) => `${c.fn} ${c.language}`)).toEqual(['extractFileAsWritten cpp']);
      expectSame('cpp only', cppOnly.value, reference('src/k/c.mm', text, 'objc'));
    });

    it('no read is given half of a surrogate pair, and a text outside ASCII is read as the reference reads it', () => {
      for (const [, , text] of SHAPES) {
        for (const t of [text, `${PAIR}${text}${PAIR}`, text.replace(/\(/g, `(${PAIR}`), text.replace(/ /g, ' ')]) {
          const parts = MM(t);
          if (parts) {
            expect(parts.cpp.isWellFormed(), t).toBe(true);
            expect(parts.sends === null || parts.sends.isWellFormed(), t).toBe(true);
            expect(objcppReference().withoutObjcppItems(t, parts.items).isWellFormed(), t).toBe(true);
          }
          expect(step('split_objcpp', t), t).toEqual(parts);
          const kernelRuns = JSON.parse(getKernel()!.debugDocument!('objcppRuns', t, 'src/Wide.mm')) as { runs: unknown[]; error: string | null };
          const want = referenceReads('src/Wide.mm', t);
          expect(kernelRuns.runs.slice(0, kernelRuns.error ? kernelRuns.runs.length : undefined), t).toEqual(want.runs.slice(0, kernelRuns.runs.length));
          if (kernelRuns.error === null) expectSame(t, tryKernelExtract('src/Wide.mm', t, 'objc', 'objcpp')!, want.result);
          else expect(kernelRuns.error, t).toMatch(/^defer: part-/);
        }
      }
    });
  });

  // --- 3n. The methods a C++ file's own macros define ----------------------------

  describe("3n. the methods a C++ file's own macros define (appendCppMacroMethods)", () => {
    /** One shape each (path, text); the fixture holds every one the brief names. */
    const SHAPES: Array<[string, string, string]> = [
      ['the fixture', 'src/cpp-macro-methods.h', fixture('cpp-macro-methods.h')],
      [
        'protobuf\'s descriptor accessors',
        'src/descriptor.h',
        'namespace google {\nnamespace protobuf {\nclass FieldDescriptor {\n public:\n  int number() const;\n};\n#define PROTOBUF_DEFINE_ACCESSOR(CLASS, FIELD, TYPE) \\\n  inline TYPE CLASS::FIELD() const { return FIELD##_; }\nPROTOBUF_DEFINE_ACCESSOR(FieldDescriptor, number, int)\n#undef PROTOBUF_DEFINE_ACCESSOR\n}  // namespace protobuf\n}  // namespace google\n',
      ],
      ['split CUDA launch bounds keep macro invocation positions', 'kernels/shift.cu', '__launch_bounds__\n(256) k();\n#define M(C) int C::f() { return 1; }\nM(A)\n#define LONGER 2\nM(B)\nnamespace n {\nM(C)\n}\n'],
      ['two macros of one name, an #undef between', 'src/redefine.cc', '#define M(C) int C::f() {}\nM(A)\n#undef M\nM(B)\n#define M(C) int C::g() {}\n#define M(C) int y;\nM(D)\n'],
      // Ids the walker took, and one invocation defining two methods of a name: `id:column`, then `id:column:k`.
      ['taken ids', 'src/taken.cc', 'class A { int f(); };\n#define M(C) int C::f() {} int C::f(int) {}\nint A::f() { return 1; } M(A) M(A)\n'],
      ['a qualified receiver owns nothing; the first class of its name owns', 'src/owner.cc', 'namespace ns { class A {}; }\nstruct A {};\nclass A;\n#define M(C) void C::f() {}\nM(ns::A) M(A) M(::A)\n'],
      ['no macro defines a method', 'src/none.cc', '#define M(x) x\nint f() { return M(1); }\n'],
      ['the first test passes, no definition', 'src/first.cc', '#define M(x) A::x {\nM(y)\n'],
      ['a variadic macro', 'src/variadic.cc', '#define V(C, ...) void C::f() {}\nV(A, 1)\n'],
      ['braces that do not balance: no scopes', 'src/unbalanced.cc', '#define M(C) int C::f() {}\nM(A)\n}\n'],
      ['a branch of an #if opens the same scope twice', 'src/branches.cc', '#define M(C) int C::f() {}\n#if X\nnamespace a {\n#else\nnamespace b {\n#endif\nM(A)\n}\n'],
      ['an argument outside the BMP (deferred: a parse error and a character outside ASCII)', 'src/pair.h', '#define PASTE(a, b) int a ## b::g() { }\nPASTE(Pair\u{1F600}, Name) PASTE(Name, Pair\u{1F600})\nint x = ;\n'],
      ['a CRLF continuation and a lone CR', 'src/crlf.cc', '#define M(C) \\\r\n  int C::f() { } \\\r\r\n  int C::g() { }\rM(A)\nM(B)\n'],
      // Each shape below is one a planted fault of the port was refused by on random texts alone.
      ['an identifier that starts with an underscore', 'src/underscore.cc', '#define M(C) int C::_get() { } int _C::f() { }\nM(_Impl)\n'],
      ['an attribute macro whose group no space follows', 'src/attr.cc', '#define M(C) FOO_BAR (x)y int C::f() { } FOO_BAR(x)\tint C::g() { }\nM(A)\n'],
      ['a #define after U+2028 or U+2029', 'src/ls.cc', 'int x;\u2028#define M(C) int C::f() { }\nM(A)\nint y;\u2029#define N(C) int C::g() { }\nN(B)\n'],
      ['a #define after a line comment that ends a line of code', 'src/after-comment.cc', 'int x; // c\n#define M(C) int C::f() { }\nM(A)\n'],
      ['raw strings with a delimiter of 16 and of 17 units', 'src/raw.cc', '#define M(C) int C::f() { }\nconst char* r = R"abcdefghijklmnop(\nM(A)\n)abcdefghijklmnop";\nconst char* s = R"abcdefghijklmnopq(\nM(B)\n)abcdefghijklmnopq";\n'],
      ['two parameters of one name', 'src/dup.cc', '#define M(C, C) int C::f() { }\nM(A, B)\n'],
      ['a BOM between the tokens of a definition', 'src/feff.cc', '#define M(C) int C::\ufefff() \ufeff{ }\nM(A)\n'],
      ['pasting with spaces around it', 'src/paste.cc', '#define M(C, n) int C ## Impl::get ##   n() { }\nM(A, X)\n'],
    ];

    /** The reference's result nodes before the pass: the wasm walker's. */
    const walkerNodes = (filePath: string, text: string) => new TreeSitterExtractor(filePath, text, 'cpp').extract().nodes;

    /** The pass alone (`cppMacroMethods`, without its caller's first test) on `nodes`, against the kernel's step. */
    function assertPass(filePath: string, text: string, nodes: ExtractionResult['nodes'], label: string): number {
      const want = cppMacroMethodsReference().cppMacroMethods(filePath, text, (t) => hook('cpp', filePath, t), nodes);
      const arg = [filePath, ...nodes.flatMap((n) => [n.id, n.kind, n.name])].join('\u0000');
      expect(step('cpp_macro_methods', text, arg), `${label}: the pass`).toEqual({
        nodes: want.nodes.map(({ updatedAt: _u, ...n }) => n),
        edges: want.edges,
      });
      return want.nodes.length;
    }

    /** Each function of the pass alone against the reference's, on the text and what it reads. */
    function assertSteps(filePath: string, text: string, label: string): void {
      const r = cppMacroMethodsReference();
      const may = r.mayDefineCppMacroMethods(text);
      expect(step('may_define_cpp_macro_methods', text), `${label}: the first test`).toBe(may);
      expect(step('may_define_cpp_macro_methods_bytes', text), `${label}: the first test on the bytes`).toBe(may);
      expect(step('cpp_code_scan', text), `${label}: cppCodeScan`).toEqual(r.cppCodeScan(text, null));
      const directives = r.cppMacroDirectives(text);
      expect(step('cpp_macro_directives', text), `${label}: cppMacroDirectives`).toEqual(directives);
      const names = [...new Set(directives.macros.map((m) => m.name))];
      if (names.length > 0) expect(step('cpp_code_scan', text, names.join('\n')), `${label}: cppCodeScan with names`).toEqual(r.cppCodeScan(text, new Set(names)));
      const calls = r.cppMacroInvocations(text, new Set(names));
      expect(step('cpp_macro_invocations', text, names.join('\n')), `${label}: cppMacroInvocations`).toEqual(calls);
      for (const m of directives.macros) {
        const pasted = m.body.replace(/\s*##\s*/g, '');
        expect(step('cpp_definition_heads', pasted), `${label}: cppDefinitionHeads of ${m.name}`).toEqual(r.cppDefinitionHeads(pasted));
        for (const c of calls.filter((x) => x.name === m.name)) {
          const expansion = r.expandCppMacro(m, c.args);
          expect(step('expand_cpp_macro', m.body, `${m.params.join('\u0001')}\u0000${c.args.join('\u0001')}`), `${label}: expandCppMacro ${m.name} at ${c.at}`).toEqual(expansion);
          for (const h of expansion === null ? [] : r.cppDefinitionHeads(expansion)) {
            expect(step('cpp_type_text', h.returnText), `${label}: cppTypeText ${h.returnText}`).toBe(r.cppTypeText(h.returnText));
          }
        }
      }
    }

    /**
     * Every entry point against the reference, full objects in emission
     * order: extractFromSource with the route on; tryKernelExtract asked;
     * tryKernelExtractRaw with the parse worker's transport and
     * materializeKernelResult. `mints`: whether the kernel minted them.
     * Each minted method is in the result once.
     */
    function assertEntryPoints(filePath: string, text: string, label: string, mints: boolean): void {
      const expected = reference(filePath, text, 'cpp');
      const routed = extractFromSource(filePath, text, 'cpp');
      expectSame(`${label} (extractFromSource)`, routed, expected);
      const ids = routed.nodes.map((n) => n.id);
      expect(new Set(ids).size, `${label}: each node once`).toBe(ids.length);
      const direct = tryKernelExtract(filePath, text, 'cpp', undefined, true);
      if (mints) expect(direct, `${label}: the kernel reads it`).not.toBeNull();
      if (direct) {
        expect(kernelMintedCppMacroMethods(direct), `${label}: minted by the kernel`).toBe(mints);
        if (mints) expectSame(`${label} (tryKernelExtract)`, direct, expected);
      }
      const raw = tryKernelExtractRaw(filePath, text, 'cpp');
      if (raw && mints) {
        // The transport exactly as parse-worker.ts builds it.
        const transport: ExtractionResult = {
          nodes: [],
          edges: [],
          unresolvedReferences: raw.requiresWritten ? [] : commonJsRequireRefs(filePath, text, 'cpp'),
          errors: raw.errors,
          durationMs: 0,
          kernelBuffers: raw.buffers,
          kernelCounts: raw.counts,
        };
        expectSame(`${label} (worker transport)`, materializeKernelResult(transport, filePath, 'cpp'), expected);
      }
    }

    /**
     * Runs `fn` with a binary that does not say it mints them (its contract
     * lists no `cppMacroMethods`, its hooks still listed) and behaves as one
     * built before them: `extractFileAsWritten` takes no seventh argument. Each
     * call's seventh argument is checked: the route does not ask.
     */
    function withoutMacroMethods<T>(fn: () => T): T {
      const kernel = getKernel() as KernelModule;
      const contractInfo = kernel.contractInfo;
      const extractFileAsWritten = kernel.extractFileAsWritten!;
      kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) => {
        expect(args[6], `${args[0]}: not asked for its macro-defined methods`).not.toBe(true);
        return extractFileAsWritten.apply(kernel, args.slice(0, 6) as typeof args);
      }) as KernelModule['extractFileAsWritten'];
      kernel.contractInfo = () => {
        const info = contractInfo.call(kernel);
        delete info.cppMacroMethods;
        return info;
      };
      resetKernelForTests();
      try {
        expect(getKernel(), 'the patched binary loads').toBe(kernel);
        return fn();
      } finally {
        kernel.contractInfo = contractInfo;
        kernel.extractFileAsWritten = extractFileAsWritten;
        resetKernelForTests();
      }
    }

    it('the contract says the kernel mints them, for C++ alone, with its hook listed', () => {
      expect(getKernel()!.contractInfo().cppMacroMethods).toEqual(['cpp']);
      expect(kernelMintsCppMacroMethods('cpp')).toBe(true);
      for (const language of ['c', 'objc', 'typescript', 'java']) expect(kernelMintsCppMacroMethods(language), language).toBe(false);
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelMintsCppMacroMethods('cpp'), 'kill switch').toBe(false);
      delete process.env.CODEGRAPH_KERNEL;
      withoutMacroMethods(() => expect(kernelMintsCppMacroMethods('cpp')).toBe(false));
      withOlderContract(() => expect(kernelMintsCppMacroMethods('cpp')).toBe(false));
      // Minted only by extractFileAsWritten: a binary that applies no C++ hook mints none.
      withoutPreParseOf('cpp', () => expect(kernelMintsCppMacroMethods('cpp')).toBe(false));
      // The parse worker keeps a C++ file on its fast path only when the binary mints them.
      const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'parse-worker.ts'), 'utf8');
      expect(worker).toMatch(/!\(language === 'cpp' && !kernelMintsCppMacroMethods\(language\) && mayDefineCppMacroMethods\(content!\)\)/);
    });

    it('each function of the pass alone, and the pass on the walker\'s nodes, in every variant', () => {
      for (const [label, filePath, text] of SHAPES) {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const name = `${label}, ${variant}`;
          assertSteps(filePath, t, name);
          assertPass(filePath, t, walkerNodes(filePath, t), name);
          // On no nodes at all, and on the kernel's own (where it reads the file).
          assertPass(filePath, t, [], `${name}, no nodes`);
          const kernelNodes = tryKernelExtract(filePath, t, 'cpp');
          if (kernelNodes) assertPass(filePath, t, kernelNodes.nodes, `${name}, the kernel's nodes`);
        }
      }
      // The fixture mints, and in every place of it the reference does.
      expect(assertPass('src/cpp-macro-methods.h', SHAPES[0]![2], walkerNodes('src/cpp-macro-methods.h', SHAPES[0]![2]), 'the fixture')).toBeGreaterThan(20);
    });

    it('the scanners and the patterns at every offset of what they read', () => {
      const r = cppMacroMethodsReference();
      const texts = [
        ' inline int Foo::bar() const { return bar_; }',
        ' void A::operator()() { } bool A::operator==(const A& o) const noexcept { } A& A::operator[]=(int) { }',
        ' template <class T> T Box<T>::get() const & { } ::A::b() -> int { } A::c() = default; A::d() : x_(0) { }',
        ' [[nodiscard]] PROTOBUF_NOINLINE int A::e() ABSL_LOCKS_EXCLUDED(mu_) override final { } "A::f() {" \'{\'',
        ' A::~A() {} A::operator new(size_t) {} A :: operator <<  (int) {} A::operator""_x(int) {}',
        'A(") (")::f( /* ) */ ) const && { }',
      ];
      for (const text of texts) {
        for (let i = 0; i <= text.length; i++) {
          expect(step('qualified_callable_at', text, String(i)), `qualifiedCallableAt ${JSON.stringify(text)} at ${i}`).toEqual(r.qualifiedCallableAt(text, i));
          expect(step('body_open_after', text, String(i)), `bodyOpenAfter ${JSON.stringify(text)} at ${i}`).toBe(r.bodyOpenAfter(text, i));
          expect(Number(step('quoted_end', text.slice(i) || '"', '0')), `quotedEnd ${JSON.stringify(text)} at ${i}`).toBe(r.quotedEnd(text.slice(i) || '"', 0));
          expect(Number(step('skip_blank_and_comments', text, String(i))), `skipBlankAndComments at ${i}`).toBe(r.skipBlankAndComments(text, i));
          for (const [o, c] of [['(', ')'], ['{', '}'], ['<', '>']] as const) {
            expect(step('matching', text, `${i} ${o} ${c}`), `matching ${o} at ${i}`).toBe(r.matching(text, i, o, c));
          }
        }
        expect(step('cpp_definition_heads', text), JSON.stringify(text)).toEqual(r.cppDefinitionHeads(text));
        expect(step('without_comments', text)).toBe(r.withoutComments(text));
        expect(step('without_line_comment', text)).toBe(r.withoutLineComment(text));
      }
      for (const [prefix, receiver, name] of [[[], 'A', 'f'], [['a', 'b'], 'b::A', 'f'], [['a', 'b'], 'x::A', 'f'], [['a', 'a'], 'a::A', 'f']] as Array<[string[], string, string]>) {
        expect(step('compose_qualified_name', receiver, [name, ...prefix].join('\u0000'))).toBe(r.composeQualifiedName(prefix, receiver, name));
      }
    });

    it('every entry point is the reference, the methods minted once, in every variant', () => {
      for (const [label, filePath, text] of SHAPES) {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          // The kernel reads every shape but the one with a parse error and a pair, and a text with a BOM or U+2028 that has an error.
          const read = tryKernelExtract(filePath, t, 'cpp', undefined, true) !== null;
          assertEntryPoints(filePath, t, `${label}, ${variant}`, read);
        }
      }
      // The fixture as written is read by the kernel, its methods minted there.
      const fx = SHAPES[0]!;
      const direct = tryKernelExtract(fx[1], fx[2], 'cpp', undefined, true)!;
      expect(kernelMintedCppMacroMethods(direct)).toBe(true);
      expect(direct.nodes.filter((n) => n.kind === 'method' && n.signature?.includes('::')).length).toBeGreaterThan(20);
    });

    it('the route asks for them for a whole C++ file only, and the parse worker\'s fast path asks too', () => {
      const kernel = getKernel() as KernelModule;
      const own = kernel.extractFileAsWritten!;
      const asked: Array<[string, string, unknown]> = [];
      kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) => {
        asked.push([args[0], args[2], args[6]]);
        return own.apply(kernel, args);
      }) as KernelModule['extractFileAsWritten'];
      const text = SHAPES[1]![2];
      try {
        extractFromSource('src/ask.h', text, 'cpp');
        tryKernelExtract('src/ask-direct.h', text, 'cpp');
        tryKernelExtractRaw('src/ask-raw.h', text, 'cpp');
        extractFromSource('src/ask.c', text, 'c');
        tryKernelExtractRaw('src/ask-raw.c', text, 'c');
      } finally {
        kernel.extractFileAsWritten = own;
      }
      expect(asked).toEqual([
        ['src/ask.h', 'cpp', true],
        ['src/ask-direct.h', 'cpp', false],
        ['src/ask-raw.h', 'cpp', true],
        ['src/ask.c', 'c', false],
        ['src/ask-raw.c', 'c', false],
      ]);
    });

    it('the old call shapes mint none; asked, the rows follow the walker\'s', () => {
      const kernel = getKernel() as KernelModule;
      const [, filePath, text] = SHAPES[0]!;
      const pre = hook('cpp', filePath, text);
      const hoisted = kernel.extractFile(filePath, pre, 'cpp', BUDGET_MS);
      for (const unasked of [
        kernel.extractFileAsWritten!(filePath, text, 'cpp', BUDGET_MS),
        kernel.extractFileAsWritten!(filePath, text, 'cpp', BUDGET_MS, undefined),
        kernel.extractFileAsWritten!(filePath, text, 'cpp', BUDGET_MS, undefined, false),
        kernel.extractFileAsWritten!(filePath, text, 'cpp', BUDGET_MS, undefined, true),
        kernel.extractFileAsWritten!(filePath, text, 'cpp', BUDGET_MS, undefined, false, false),
      ]) {
        for (const k of ['nodes', 'edges', 'refs', 'arena'] as const) expect(unasked[k].equals(hoisted[k]), `unasked: ${k}`).toBe(true);
      }
      const asked = decodeExtractBuffers(kernel.extractFileAsWritten!(filePath, text, 'cpp', BUDGET_MS, undefined, false, true), filePath, 'cpp');
      const walk = decodeExtractBuffers(hoisted, filePath, 'cpp');
      expectSame('the walker\'s rows first', { ...asked, nodes: asked.nodes.slice(0, walk.nodes.length), edges: asked.edges.slice(0, walk.edges.length) }, walk);
      // The rest: the reference's pass on the walker's nodes, in its order.
      const want = cppMacroMethodsReference().cppMacroMethods(filePath, text, (t) => hook('cpp', filePath, t), walk.nodes);
      expectSame(
        'the minted rows',
        { ...asked, nodes: asked.nodes.slice(walk.nodes.length), edges: asked.edges.slice(walk.edges.length), unresolvedReferences: [], errors: [] },
        { nodes: want.nodes, edges: want.edges, unresolvedReferences: [], errors: [], durationMs: 0 }
      );
      // Another language is never given them.
      const c = kernel.extractFileAsWritten!('src/a.c', text, 'c', BUDGET_MS, undefined, false, true);
      const c0 = kernel.extractFileAsWritten!('src/a.c', text, 'c', BUDGET_MS);
      expect(c.nodes.equals(c0.nodes) && c.edges.equals(c0.edges)).toBe(true);
    });

    it('an older binary and an older route: each method minted once, by the TypeScript pass', () => {
      for (const contract of [withoutMacroMethods, withOlderContract]) {
        contract(() => {
          for (const [label, filePath, text] of SHAPES) {
            const routed = extractFromSource(filePath, text, 'cpp');
            expectSame(`${label}, older binary`, routed, reference(filePath, text, 'cpp'));
            const direct = tryKernelExtract(filePath, text, 'cpp', undefined, true);
            if (direct) expect(kernelMintedCppMacroMethods(direct), label).toBe(false);
          }
        });
      }
      // A route built before them calls extractFileAsWritten with six arguments and runs the pass itself.
      const kernel = getKernel() as KernelModule;
      for (const [label, filePath, text] of SHAPES) {
        let buffers: KernelBuffers;
        try {
          buffers = kernel.extractFileAsWritten!(filePath, text, 'cpp', BUDGET_MS, undefined, false);
        } catch {
          continue;
        }
        const result = decodeExtractBuffers(buffers, filePath, 'cpp');
        appendCppMacroMethods(result, filePath, text, (t) => hook('cpp', filePath, t));
        const ids = result.nodes.map((n) => n.id);
        expect(new Set(ids).size, `${label}: each once`).toBe(ids.length);
        expectSame(`${label}, older route`, result, reference(filePath, text, 'cpp'));
      }
    });

    it('a deferred file, the kill switch and a timed-out file: the TypeScript pass, once', () => {
      const [, pairPath, pairText] = SHAPES.find(([label]) => label.startsWith('an argument outside the BMP'))!;
      for (const entry of ['tryKernelExtract', 'tryKernelExtractRaw'] as const) {
        const file = `${entry}/${pairPath}`;
        expect((entry === 'tryKernelExtract' ? tryKernelExtract(file, pairText, 'cpp', undefined, true) : tryKernelExtractRaw(file, pairText, 'cpp')), entry).toBeNull();
        const routed = extractFromSource(file, pairText, 'cpp');
        expect(kernelMintedCppMacroMethods(routed)).toBe(false);
        expect(routed.nodes.filter((n) => n.name === 'PairName' || n.name === 'g').length, `${entry}: minted`).toBeGreaterThan(0);
        expectSame(`${entry} fallback`, routed, reference(file, pairText, 'cpp'));
      }
      process.env.CODEGRAPH_KERNEL = '0';
      const killed = extractFromSource(SHAPES[0]![1], SHAPES[0]![2], 'cpp');
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernelMintedCppMacroMethods(killed)).toBe(false);
      expectSame('kill switch', killed, reference(SHAPES[0]![1], SHAPES[0]![2], 'cpp'));
      // C++ not routed (CODEGRAPH_KERNEL_LANGS): the wasm extractor's result, the TypeScript pass on it.
      process.env.CODEGRAPH_KERNEL_LANGS = 'c';
      const unrouted = kernelCalls(() => extractFromSource('src/unrouted.h', SHAPES[0]![2], 'cpp'));
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      expect(unrouted.calls).toEqual([]);
      expect(kernelMintedCppMacroMethods(unrouted.value)).toBe(false);
      expectSame('not routed', unrouted.value, reference('src/unrouted.h', SHAPES[0]![2], 'cpp'));
      // A parse that runs past its budget: the timeout is the file's result, and the TypeScript pass
      // mints the methods on it, as it does after the kernel today.
      const kernel = getKernel() as KernelModule;
      const own = kernel.extractFileAsWritten!;
      kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) =>
        own.call(kernel, args[0], args[1], args[2], 0, undefined, args[5], args[6])) as KernelModule['extractFileAsWritten'];
      const big = SHAPES[1]![2] + 'int f() { return g(1, 2, 3); }\n'.repeat(5_000);
      try {
        const timedOut = extractFromSource('src/big.h', big, 'cpp');
        expect(timedOut.errors[0]!.message).toMatch(/Parse timed out after|ran past its/);
        expect(kernelMintedCppMacroMethods(timedOut)).toBe(false);
        const want = cppMacroMethodsReference().cppMacroMethods('src/big.h', big, (t) => hook('cpp', 'src/big.h', t), []);
        expect(want.nodes.length).toBe(1);
        expect(timedOut.nodes.map(({ updatedAt: _u, ...n }) => n)).toEqual(want.nodes.map(({ updatedAt: _u, ...n }) => n));
      } finally {
        kernel.extractFileAsWritten = own;
      }
    });

    it('an Objective-C++ file\'s C++ part is never given them, as the reference never runs the pass on it', () => {
      const mm = '#define M(C) int C::f() { return 1; }\nnamespace n {\nclass A { int f(); };\nM(A)\n}\n@interface B : NSObject\n- (void)g;\n@end\n@implementation B\n- (void)g { }\n@end\n';
      const kernel = getKernel() as KernelModule;
      const own = kernel.extractFileAsWritten!;
      const asked: unknown[] = [];
      kernel.extractFileAsWritten = ((...args: Parameters<NonNullable<KernelModule['extractFileAsWritten']>>) => {
        asked.push(args[6]);
        return own.apply(kernel, args);
      }) as KernelModule['extractFileAsWritten'];
      const ownDocument = kernel.extractDocument;
      try {
        // Read whole by the kernel (a document of kind `objcpp`, section 3m): no part call is
        // made, and the result is the reference's, which holds no such method.
        const routed = extractFromSource('src/A.mm', mm, 'objc');
        const expected = reference('src/A.mm', mm, 'objc');
        expectSame('objcpp', routed, expected);
        expect(expected.nodes.filter((n) => n.kind === 'method' && n.name === 'f' && n.signature?.includes('A::f'))).toEqual([]);
        expect(asked.every((a) => a !== true), 'no part asked').toBe(true);
        // Where the document defers, the TypeScript reader makes its reads one by one, each
        // part through extractFileAsWritten: none is asked for the methods.
        asked.length = 0;
        kernel.extractDocument = ((filePath: string, content: string, kind: string, language: string, budget?: number) => {
          if (kind === 'objcpp') throw new Error('defer: part-deferred: this test defers the document');
          return ownDocument!.call(kernel, filePath, content, kind, language, budget);
        }) as KernelModule['extractDocument'];
        expectSame('objcpp, in parts', extractFromSource('src/A.mm', mm, 'objc'), expected);
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every((a) => a !== true), 'no part asked').toBe(true);
      } finally {
        kernel.extractFileAsWritten = own;
        kernel.extractDocument = ownDocument;
      }
    });
  });

  // --- 4. The hoisted call against the kernel-applied call ------------------------

  describe('4. the hoisted call against the kernel-applied call', () => {
    /** Whether the five buffers are equal byte for byte, but the meta's wall-clock duration. */
    function buffersEqual(a: KernelBuffers, b: KernelBuffers): boolean {
      const meta = (m: Buffer) => Buffer.concat([m.subarray(0, META.durationMs), m.subarray(META.durationMs + 8)]);
      return meta(a.meta).equals(meta(b.meta)) && (['nodes', 'edges', 'refs', 'arena'] as const).every((k) => a[k].equals(b[k]));
    }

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
      ['src/preparse-jsx-names.jsx', 'jsx', fixture('preparse-jsx-names.jsx')],
      ['src/preparse-jsx-names.js', 'javascript', fixture('preparse-jsx-names.jsx')],
      ['src/broken-shapes.js', 'javascript', fixture('broken-shapes.js')],
      ['src/broken-shapes.jsx', 'jsx', fixture('broken-shapes.jsx')],
      ['src/in-bodies.js', 'javascript', 'export function T() { return <div class="t" for="x">{f()}</div>; }\nexport const U = () => <label for="n">{g()}</label>;\n'],
      ['src/preparse-c.c', 'c', fixture('preparse-c.c')],
      ['src/torture.c', 'c', fixture('torture.c')],
      ['src/torture-macros.c', 'c', fixture('torture-macros.c')],
      ['src/broken-shapes.c', 'c', fixture('broken-shapes.c')],
      ['src/va-arg.c', 'c', 'void f(va_list ap) {\n  s = va_arg (ap, const char *);\n}\n'],
      ['src/code-points.c', 'c', '/* \u{1F600} */ void f(void) { x = kzalloc_obj(struct foo); }\n/*' + '\u{1F600}'.repeat(10) + '*/f(struct a)\n'],
      ['src/preparse-cpp.cpp', 'cpp', fixture('preparse-cpp.cpp')],
      ['shaders/preparse-cpp.metal', 'cpp', fixture('preparse-cpp.metal')],
      ['kernels/preparse-cpp.cu', 'cpp', fixture('preparse-cpp.cu')],
      ['src/torture.cpp', 'cpp', fixture('torture.cpp')],
      ['src/torture-macros-ctors.cpp', 'cpp', fixture('torture-macros-ctors.cpp')],
      ['src/shift.cu', 'cpp', '__launch_bounds__\n(256) k();\n#define AB 1\nint y;\n#define LONGER 2\nint z;\n'],
      ['src/preparse-objc.m', 'objc', fixture('preparse-objc.m')],
      ['src/torture.m', 'objc', fixture('torture.m')],
      ['src/broken-shapes.m', 'objc', fixture('broken-shapes.m')],
      ['src/broken-wide.m', 'objc', fixture('broken-wide.m')],
      ['src/torture-objc.h', 'objc', fixture('torture-objc.h')],
      ['src/Shim.m', 'objc', '@interface RCT_EXTERN_REMAP_MODULE(js, Name, RCTViewManager)\nRCT_EXPORT_VIEW_PROPERTY(p, BOOL);\n- (void)f { g(); }\n@end\n'],
      ['src/preparse-kotlin.kt', 'kotlin', fixture('preparse-kotlin.kt')],
      ['src/broken-funinterface.kt', 'kotlin', fixture('broken-funinterface.kt')],
      ['src/broken-shapes.kt', 'kotlin', fixture('broken-shapes.kt')],
      ['src/torture.kt', 'kotlin', fixture('torture.kt')],
      ['src/guard.kt', 'kotlin', 'fun f(x: Any, n: Int) = when (x) {\n    is String if n > 0 -> g(x)\n    else -> 0\n}\n'],
      ['src/preparse-offsets.php', 'php', fixture('preparse-offsets.php')],
      ['src/torture.php', 'php', fixture('torture.php')],
      ['src/broken-shapes.php', 'php', fixture('broken-shapes.php')],
      ['src/preparse-composition.swift', 'swift', fixture('preparse-composition.swift')],
      ['src/torture.swift', 'swift', fixture('torture.swift')],
      ['src/broken-shapes.swift', 'swift', fixture('broken-shapes.swift')],
      ['src/Torture.vb', 'vbnet', fixture('Torture.vb')],
      ['src/TortureTopLevel.vb', 'vbnet', fixture('TortureTopLevel.vb')],
      ['src/broken-shapes.vb', 'vbnet', fixture('broken-shapes.vb')],
      ['src/preparse-sql-includes.cbl', 'cobol', fixture('preparse-sql-includes.cbl')],
      ['src/preparse-free-includes.cob', 'cobol', fixture('preparse-free-includes.cob')],
      ['src/torture-free.cob', 'cobol', fixture('torture-free.cob')],
      ['src/broken-free.cob', 'cobol', fixture('broken-free.cob')],
      ['src/torture.cbl', 'cobol', fixture('torture.cbl')],
      // ArkTS (TypeScript's hook under its own id), and the CommonJS references of a whole file.
      ['src/preparse-arkts.ets', 'arkts', fixture('preparse-arkts.ets')],
      ['src/torture.ets', 'arkts', fixture('torture.ets')],
      ['src/broken-shapes.ets', 'arkts', fixture('broken-shapes.ets')],
      ['src/commonjs-requires.js', 'javascript', fixture('commonjs-requires.js')],
      ['src/commonjs-requires.jsx', 'jsx', fixture('commonjs-requires.js')],
      ['src/commonjs-requires.ts', 'typescript', fixture('commonjs-requires.ts')],
      ['src/commonjs-requires.tsx', 'tsx', fixture('commonjs-requires.ts')],
      ['src/commonjs-flow.js', 'tsx', fixture('commonjs-flow.js')],
      ['src/commonjs-jsx.js', 'javascript', 'const m = require("./m");\nexport const B = () => <div class="b">{m()}</div>;\n'],
      // An Objective-C++ file's reads (3m), each a text of its language read with the `.mm` path.
      ...(['torture-objcpp.mm', 'objcpp-shapes.mm'] as const).flatMap((name): Array<[string, Language, string]> => {
        const parts = objcppReference().splitObjcpp(fixture(name))!;
        return [[`src/${name}`, 'cpp', parts.cpp], [`src/${name}`, 'objc', parts.sends!], [`src/${name}`, 'objc', objcppReference().withoutObjcppItems(fixture(name), parts.items)]];
      }),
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
            applied = kernel.extractFileAsWritten!(filePath, t, language, BUDGET_MS, undefined, kernelWritesCommonJsRequires(language));
          } catch (err) {
            applied = String((err as Error).message);
          }
          if (typeof hoisted === 'string' || typeof applied === 'string') {
            expect(applied, `${label}: the same deferral`).toBe(hoisted);
            continue;
          }
          // The applied call's buffers end with the file's CommonJS references, which the hoisted call does not write.
          if (kernelWritesCommonJsRequires(language)) hoisted = withRequireRows(hoisted, requireRows(filePath, language, t));
          if ((language === 'javascript' || language === 'jsx') && pre !== t && !buffersEqual(hoisted, applied)) {
            // Given the hook's output the kernel reads the stand-ins it
            // parsed; applying the hook it reads the text as written, as the
            // reference does. The two differ where the hoisted reading stored
            // a stand-in, whole (the files the route handed to the wasm
            // extractor) or cut by a length limit (a signature's end, which
            // the route did not see), and the applied one is the reference's.
            const decoded = decodeExtractBuffers(applied, filePath, language);
            if (!kernelWritesCommonJsRequires(language)) pushAll(decoded.unresolvedReferences, commonJsRequireRefs(filePath, t, language));
            expectSame(label, decoded, reference(filePath, t, language));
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

    it('C++ asked for its macro-defined methods: the hoisted call\'s buffers, then the reference\'s methods after them', () => {
      const kernel = getKernel() as KernelModule;
      const cpp = TEXTS.filter(([, language]) => language === 'cpp');
      cpp.push(['src/cpp-macro-methods.h', 'cpp', fixture('cpp-macro-methods.h')]);
      cpp.push(['kernels/macro-shift.cu', 'cpp', '__launch_bounds__\n(256) k();\n#define M(C) int C::f() { return 1; }\nM(A)\n#define LONGER 2\nM(B)\n']);
      let minting = 0;
      for (const [filePath, , text] of cpp) {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${filePath}, ${variant}`;
          let hoisted: KernelBuffers | string;
          let asked: KernelBuffers | string;
          try {
            hoisted = kernel.extractFile(filePath, hook('cpp', filePath, t), 'cpp', BUDGET_MS);
          } catch (err) {
            hoisted = String((err as Error).message);
          }
          try {
            asked = kernel.extractFileAsWritten!(filePath, t, 'cpp', BUDGET_MS, undefined, false, true);
          } catch (err) {
            asked = String((err as Error).message);
          }
          if (typeof hoisted === 'string' || typeof asked === 'string') {
            expect(asked, `${label}: the same deferral`).toBe(hoisted);
            continue;
          }
          // Byte for byte up to the rows the pass appends; the references and the errors as they were.
          for (const k of ['nodes', 'edges', 'arena'] as const) expect(asked[k].subarray(0, hoisted[k].length).equals(hoisted[k]), `${label}: ${k}`).toBe(true);
          expect(asked.refs.equals(hoisted.refs), `${label}: refs`).toBe(true);
          const walk = decodeExtractBuffers(hoisted, filePath, 'cpp');
          const got = decodeExtractBuffers(asked, filePath, 'cpp');
          const want = cppMacroMethodsReference().cppMacroMethods(filePath, t, (x) => hook('cpp', filePath, x), walk.nodes);
          if (cppMacroMethodsReference().mayDefineCppMacroMethods(t) && want.nodes.length > 0) minting++;
          else expect(asked.nodes.length, `${label}: nothing minted`).toBe(hoisted.nodes.length);
          if (!cppMacroMethodsReference().mayDefineCppMacroMethods(t)) continue;
          pushAll(walk.nodes, want.nodes);
          pushAll(walk.edges, want.edges);
          expectSame(label, got, walk);
        }
      }
      expect(minting, 'texts that mint').toBeGreaterThan(5);
    });

    it('pascal: buffers are equal, the hoisted call given the text as written for its signatures', async () => {
      await loadGrammarsForLanguages(['pascal']);
      const kernel = getKernel() as KernelModule;
      for (const name of PASCAL_FIXTURES) {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          const label = `${name}, ${variant}`;
          const pre = hook('pascal', `src/${name}`, t);
          let hoisted: KernelBuffers | string;
          let applied: KernelBuffers | string;
          try {
            hoisted = kernel.extractFile(`src/${name}`, pre, 'pascal', BUDGET_MS, pre !== t ? t : undefined);
          } catch (err) {
            hoisted = String((err as Error).message);
          }
          try {
            applied = kernel.extractFileAsWritten!(`src/${name}`, t, 'pascal', BUDGET_MS);
          } catch (err) {
            applied = String((err as Error).message);
          }
          if (typeof hoisted === 'string' || typeof applied === 'string') {
            expect(applied, `${label}: the same deferral`).toBe(hoisted);
            continue;
          }
          sameBuffers(label, hoisted, applied);
        }
      }
    });
  });

  // --- 5. Pascal ------------------------------------------------------------------

  describe('5. Pascal', () => {
    beforeAll(async () => {
      await loadGrammarsForLanguages(['pascal']);
    });

    const ref = pascalReference();
    const MAY_NEED_FIXES = /\{\$|\[|\bfor\s+var\b|\bproperty\b|\brecord\b|\braise\b|\bgoto\b/i;
    const isAscii = (t: string): boolean => /^[\x00-\x7f]*$/.test(t);

    /** The hook, its first test on units and bytes, the groups, and the whole result. */
    function assertPascal(text: string, label: string, filePath = 'src/A.pas'): void {
      assertHookParity('pascal', filePath, text, label);
      expect(step('pre_parse_pascal', text), `${label}: preParsePascal`).toBe(preParsePascal(text));
      const mnf = MAY_NEED_FIXES.test(text);
      expect(step('may_need_fixes', text), `${label}: MAY_NEED_FIXES`).toBe(mnf);
      expect(step('may_need_fixes_bytes', text), `${label}: MAY_NEED_FIXES on bytes`).toBe(mnf);
      expect(step('may_change', text, `pascal\n${filePath}`), `${label}: the cheap test is the first test`).toBe(mnf);
      expect(step('conditional_groups', text), `${label}: conditionalGroups`).toEqual(ref.conditionalGroups(text));
      assertRouteParity(filePath, text, 'pascal', isAscii(text));
    }

    /** Each function alone at every position of `text` (where it starts a call), against the reference's. */
    function assertEachFunction(text: string, label: string): void {
      const n = text.length;
      const at = (re: RegExp): number[] => [...text.matchAll(re)].map((m) => m.index!);
      for (let i = 0; i <= n; i++) {
        const l = `${label} at ${i}`;
        expect(step('comment_or_string_end', text, `${i}`), `${l}: commentOrStringEnd`).toBe(ref.commentOrStringEnd(text, i));
        expect(step('token_end_before', text, `${i}`), `${l}: tokenEndBefore`).toBe(ref.tokenEndBefore(text, i));
        expect(step('word_start_before', text, `${i}`), `${l}: wordStartBefore`).toBe(ref.wordStartBefore(text, i));
        expect(step('semicolon_end', text, `${i},500`), `${l}: semicolonEnd`).toBe(ref.semicolonEnd(text, i, 500));
        expect(step('semicolon_end', text, `${i},3`), `${l}: semicolonEnd, 3`).toBe(ref.semicolonEnd(text, i, 3));
        expect(step('routine_name_end', text, `${i}`), `${l}: routineNameEnd`).toBe(ref.routineNameEnd(text, i));
        expect(step('class_before', text, `${i}`), `${l}: classBefore`).toBe(ref.classBefore(text, i));
        expect(step('record_end', text, `${i}`), `${l}: recordEnd`).toBe(ref.recordEnd(text, i));
        expect(step('anonymous_record_decl_start', text, `${i}`), `${l}: anonymousRecordDeclStart`).toBe(ref.anonymousRecordDeclStart(text, i));
        expect(step('holds_body', text, `${i},${n}`), `${l}: holdsBody`).toBe(ref.holdsBody(text, i, n));
        expect(step('holds_block', text, `${i},${n}`), `${l}: holdsBlock`).toBe(ref.holdsBlock(text, i, n));
        for (const bare of [0, 1]) {
          expect(step('statements_shape', text, `${i},${n},${bare}`), `${l}: statementsShape`).toBe(ref.statementsShape(text, i, n, bare === 1));
        }
      }
      for (const i of at(/\[/g)) expect(step('attribute_end', text, `${i}`), `${label}: attributeEnd at ${i}`).toBe(ref.attributeEnd(text, i));
      for (const i of at(/\{\$/g)) expect(step('conditional_kind', text, `${i}`), `${label}: conditionalKind at ${i}`).toBe(ref.conditionalKind(text, i));
      for (const i of at(/\(/g)) {
        const ranges: number[] = [];
        const next = ref.scanParameterList(text, i, ranges);
        expect(step('scan_parameter_list', text, `${i}`), `${label}: scanParameterList at ${i}`).toEqual({ next, ranges, words: [] });
      }
      for (const i of at(/for/gi)) {
        const ranges: number[] = [];
        const next = ref.scanForInVariable(text, i + 3, ranges);
        expect(step('scan_for_in_variable', text, `${i + 3}`), `${label}: scanForInVariable at ${i + 3}`).toEqual({ next, ranges, words: [] });
      }
      for (const i of at(/property/gi)) {
        const ranges: number[] = [];
        const next = ref.scanPropertyOverride(text, i, i + 8, ranges);
        expect(step('scan_property_override', text, `${i},${i + 8}`), `${label}: scanPropertyOverride at ${i}`).toEqual({ next, ranges, words: [] });
      }
      for (const i of at(/record/gi)) {
        const ranges: number[] = [];
        const words: unknown[] = [];
        const next = ref.scanAnonymousRecord(text, i, i + 6, ranges, words);
        expect(step('scan_anonymous_record', text, `${i},${i + 6}`), `${label}: scanAnonymousRecord at ${i}`).toEqual({ next, ranges, words });
      }
      for (const g of ref.conditionalGroups(text) as Array<{ bounds: number[] }>) {
        for (let b = 1; b < g.bounds.length - 1; b += 2) {
          const [from, to] = [g.bounds[b]!, g.bounds[b + 1]!];
          expect(step('holds_body', text, `${from},${to}`), `${label}: holdsBody ${from}`).toBe(ref.holdsBody(text, from, to));
          expect(step('statements_shape', text, `${from},${to},1`), `${label}: statementsShape ${from}`).toBe(ref.statementsShape(text, from, to, true));
          expect(step('statements_shape', text, `${from},${to},0`), `${label}: statementsShape ${from}`).toBe(ref.statementsShape(text, from, to, false));
        }
      }
    }

    const SHAPES: Array<[string, string]> = [
      // A parameter attribute, before and after a modifier, with arguments, strings and comments.
      ['parameter attributes', "procedure P(const [ref] A: Integer; [ref] const B: T; [X('a;b', [1])] C: T; var [Y] D; [Z{c}] E);\n"],
      ['an attribute that is no attribute', "procedure P([A(]) B: T; [A;] C; [A) D; [ E: T);\nprocedure Q(\n  [A('x'\n  ] B: T);\n"],
      ['a routine name before its parameters', 'procedure TFoo<T>.Bar<U>([A] X: T);\nfunction Get<T: class, constructor>([A] X: T): T;\nprocedure P<T;([A] X: T);\nprocedure TFoo.\n  Bar([A] X);\n'],
      ['class operator and a call named Operator', 'class operator Add(const [ref] A, B: T): T;\nOperator([1, 2]);\noperator Sub([A] X: T): T;\n'],
      ['for var ... in', 'for var lItem in AList do X;\nfor var H: THandle in Hs do Y;\nfor var I: TPair<string, TList<Integer>> in P do Z;\nfor var I := 0 to 3 do;\nfor var J: Integer := 0 to 3 do;\nfor var K: T do;\nfor var (*c*) L {d} in M do;\nfor var M: array[0..1] of T in N do;\n'],
      ['property overrides', 'property OwnsObjects;\nproperty Cursor default crIBeam;\nclass property Color stored IsColorStored;\nCLASS  PROPERTY X;\nproperty Items[I: Integer]: T;\nproperty X: Integer;\nproperty 1;\nproperty X default (a; b);\nproperty\n'],
      ['conditionals after a routine header', 'procedure KeyUp(var Key: Word); {$IFDEF LINUX} var Code: Byte; {$ENDIF}\nbegin end;\nfunction Get: Integer; overload; {$IFDEF HASINLINE}inline;{$ENDIF}\nfunction F: T; {$IFDEF A} begin end; {$ELSE} begin X; end; {$ENDIF}\nprocedure Q; message WM_X; {$IFDEF B} {$IFDEF C} var a: b; {$ENDIF} {$ENDIF}\nprocedure R; {$IFDEF D} procedure Inner; begin end; {$ELSE} begin end; {$ENDIF}\nprocedure S; {$IFDEF E} procedure Fwd; forward; begin end; {$ELSE} begin end; {$ENDIF}\n'],
      ['duplicate begins', 'procedure P;\n{$IFDEF FOLDING}\nvar I: Integer;\nbegin\n  I := 0;\n{$ELSE}\nbegin\n{$ENDIF}\n  X;\nend;\n'],
      ['a case or a try for the same end', 'procedure P;\nbegin\n{$IFDEF X86} case R of 1: ; else {$ELSE} if V = nil then begin {$ENDIF}\n  X;\nend;\n{$IFDEF FT} try {$ELSE} begin {$ENDIF} Y; end;\nend;\n'],
      ['an assembler body beside a Pascal one', 'procedure Fast(V: Pointer);\n{$IFDEF WIN32_ASM}\nasm\n  mov eax, 1\n{$ELSE}\nbegin\n  V := nil;\n{$ENDIF}\nend;\n'],
      ['nested conditionals at a body start', 'procedure P;\n{$IFNDEF WIN32_ASM} {$IFNDEF CPUX64} begin x; {$ELSE} begin {$ENDIF} {$ELSE} asm nop {$ENDIF}\nend;\nprocedure Q; {$IFDEF A} asm nop {$ELSE} {$IFDEF B} asm nop {$ELSE} begin {$ENDIF} {$ENDIF} end;\n'],
      ['anonymous records', 'type T = class\n  AlgData: record case Integer of 1: (A: Integer); end;\n  Stack: array[1..32] of record First, Last: LongInt; end;\n  P: packed record X: Integer end\nend;\nconst C: record A: Integer end = (A: 1);\ntype TT = array[0..1] of packed record A: B end;\ntype N = record A: Integer; end;\nvar R: record; X: record procedure P; end;\nF(G: record A: B end);\n'],
      ['records whose fields hold routine types', 'var\n  E: record OnIdle: procedure of object; Get: reference to function: Integer; Args: array of const; end;\n  F: record P: procedure(A: Integer); end;\n'],
      ['re-raises', 'try X; except Log; raise; end;\nif A then raise else B;\ncase X of 1: raise end;\nraise E;\nraise\n;\nraise {c} until\n'],
      ['labels that end a block', 'quit: end;\nL1 : until X;\n@z: end;\nX := Y: end;\nA:= end;\nLbl:\n  finally\n'],
      ['alternative statements after a case label', 'case Op of\n  1: {$IFDEF U} begin A; end; {$ELSE} while B do Inc(N); {$ENDIF}\n  2: {$IFDEF U} Exit {$ELSE} List.Clear; {$ENDIF}\nend;\n'],
      ['alternative statements ending in each way a statement can', "case X of\n  1: {$IFDEF U} A := P^ {$ELSE} B := Q^ {$ENDIF}\n  2: {$IFDEF V} F(1) {$ELSE} G[2] {$ENDIF};\n  3: {$IFDEF W} S := 'a' {$ELSE} N := 0 {$ENDIF}\nend;\nif A then {$IFDEF X} X and {$ELSE} Y {$ENDIF} else B;\nwhile C do {$IFDEF Y} repeat D until E {$ELSE} F {$ENDIF};\n"],
      ['for var with a word that ends the type', 'for var I: T downto X in L do;\nfor var J: T to K in L do;\nfor var K: T begin in L do;\nfor var M: TList<T> do in L;\n'],
      ['alternative statements after then, else and do', 'if C then {$IFDEF X} A := 1 {$ELSE} A := 2 {$ENDIF} else B;\nwhile D do {$IFDEF Y} F(1) {$ELSE} G(2); {$ENDIF}\nif E then {$IFDEF Z} if F then {$ELSE} begin {$ENDIF} H;\n'],
      ['directives in strings and comments', "S := '{$IFDEF X}'; { {$ELSE} } (*$IFDEF Y*) // {$ENDIF}\nprocedure P; {$IFDEF A} var a: b; {$ENDIF}\n"],
      ['keywords in every case and escaped', 'PROCEDURE P([A] X); Property X; RECORD; FOR VAR I IN L DO; RAISE; &begin: end; &property X;\n'],
      ['the Kelvin sign and a dotted I in keywords', 'var R: PACKED record A: Integer end;\nprocedure Q; iochecK; {$IFDEF Y} var a: b; {$ENDIF}\nprocedure R; İnline; {$IFDEF Z} var c: d; {$ENDIF}\n{$İFDEF X} {$ENDIF}\n'],
      ['characters outside the BMP beside each fix', "procedure P(const [ref😀] A😀: T; [X('😀')] B: T);\nfor var I😀: T😀 in L do;\nproperty 😀X default 😀;\n😀raise; q😀: end;\nvar R: record A😀: Integer end;\n"],
      ['an unterminated comment, string and directive', "procedure P([A('x] B);\n{$IFDEF X\nprocedure Q; (* open\n"],
      ['the end of the text right after a keyword', 'for var'],
      ['the end of the text after property', 'class property'],
      ['the end of the text after record', 'X: packed record'],
      ['the end of the text in a directive', 'procedure P; {$IF'],
      ['only a bracket', '['],
      ['nothing to fix', 'unit U;\ninterface\nimplementation\nprocedure P;\nbegin\n  Q(1);\nend;\nend.\n'],
      ['empty', ''],
    ];

    for (const [name, text] of SHAPES) {
      it(`${name}: the hook's text, each of its functions and the whole result`, () => {
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertPascal(t, `${name}, ${variant}`, `src/${variant.replace(/\W/g, '')}/A.pas`);
        }
        assertEachFunction(text, name);
      });
    }

    for (const name of PASCAL_FIXTURES) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) assertPascal(make(text), `${name}, ${variant}`, `src/${variant.replace(/\W/g, '')}/${name}`);
      });
    }

    it('the shapes fixture changes under the hook, and its signatures read the text as written', () => {
      const text = fixture('preparse-pascal.pas');
      expect(preParsePascal(text)).not.toBe(text);
      const r = tryKernelExtract('src/preparse-pascal.pas', text, 'pascal')!;
      expect(r.nodes.find((n) => n.name === 'Attr')?.signature).toBe("(const [ref] AValue: Integer; [Desc('a;b')] Owner: TObject; [Weak] const Tail: string = 'x')");
      expectSame('shapes', r, reference('src/preparse-pascal.pas', text, 'pascal'));
    });

    it('each limit, a text just under it and one just over (edges from the reference)', () => {
      const LIMITS: Array<[string, (n: number) => string, number]> = [
        ['MAX_ATTRIBUTE_LENGTH', (n) => `procedure P([A('${'x'.repeat(n)}')] B: T);`, 1993],
        ['MAX_LOOP_TYPE_LENGTH', (n) => `for var I: T${'x'.repeat(n)} in L do`, 495],
        ['MAX_OVERRIDE_LENGTH', (n) => `property X default ${'y'.repeat(n)};`, 491],
        ['MAX_HEADER_PART_LENGTH (the header)', (n) => `procedure P(A: T) ${'x'.repeat(n)}; {$IFDEF X} var a: b; {$ENDIF}`, 498],
        ['MAX_HEADER_PART_LENGTH (a hint)', (n) => `procedure P; inline ${'h'.repeat(n)}; {$IFDEF X} var a: b; {$ENDIF}`, 492],
        ['MAX_RECORD_LENGTH', (n) => `F: record ${'A: B; '.repeat(n)}end;`, 3333],
      ];
      for (const [name, make, under] of LIMITS) {
        const [a, b] = [make(under), make(under + 1)];
        expect(preParsePascal(a), `${name}: under the limit the reference rewrites`).not.toBe(a);
        expect(preParsePascal(b), `${name}: over the limit it does not`).toBe(b);
        assertPascal(a, `${name} under`);
        assertPascal(b, `${name} over`);
      }
    });

    it('applyEdits alone: overlapping, nested, equal, empty and out-of-order ranges, and words', () => {
      const text = 'abc\r\ndefgh😀ij kl';
      const cases: Array<[number[], Array<[number, number, string]>]> = [
        [[], [[2, 6, 'XY']]],
        [[2, 6], [[2, 6, 'XY']]],
        [[5, 7, 1, 3, 2, 6, 4, 4, 8, 9, 8, 8], []],
        [[1, 4], [[3, 6, 'QQ'], [7, 8, 'LONG']]],
        [[0, 3, 0, 3, 0, 2], [[0, 3, 'end'], [0, 3, ';']]],
        [[8, 40], [[12, 13, 'x']]],
        [[10, 11], []],
        [[0, text.length], []],
      ];
      for (const [ranges, words] of cases) {
        const arg = [ranges.join(','), ...words.map(([a, b, w]) => `${a},${b},${w}`)].join('\n');
        const want = ranges.length === 0 && words.length === 0 ? text : ref.applyEdits(text, ranges, words);
        expect(step('apply_edits', text, arg), arg).toBe(want);
      }
    });

    it('a word compares after JavaScript\'s toLowerCase(): the Kelvin sign is k, a dotted I is no i', () => {
      // Computed, not remembered: the units from U+0080 up whose lowercase holds an ASCII unit.
      const lowerAscii: string[] = [];
      for (let u = 0x80; u <= 0xffff; u++) {
        if ([...String.fromCharCode(u).toLowerCase()].some((c) => c.charCodeAt(0) < 0x80)) lowerAscii.push(u.toString(16));
      }
      expect(lowerAscii).toEqual(['130', '212a']);
      for (const t of ['var R: PACKED record A: B end;', 'procedure Q; iochecK; {$IFDEF Y} var a: b; {$ENDIF}', 'FOR VAR I IN L', 'Raise;']) {
        expect(preParsePascal(t), t).not.toBe(t);
        assertPascal(t, t);
      }
      for (const t of ['procedure R; İnline; {$IFDEF Z} var c: d; {$ENDIF}', 'var R: İ record A: B end;']) assertPascal(t, t);
    });
  });

  // --- PHP, Swift, VB.NET and COBOL ------------------------------------------------

  /**
   * A function or a pattern a language's module keeps to itself, read out of
   * its source and compiled alone: the reference itself, not a copy. Fails by
   * name when the module no longer holds it.
   */
  function privateOf<T>(file: string, name: string): T {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'languages', file), 'utf8');
    let text: string;
    const at = src.indexOf(`function ${name}(`);
    if (at >= 0) {
      const end = /\r?\n\}\r?\n/.exec(src.slice(at));
      if (!end) throw new Error(`${file}: no end of function ${name}`);
      text = src.slice(at, at + end.index + end[0].length);
    } else {
      const m = new RegExp(`const ${name} =\\s*(/.+/[a-z]*);`).exec(src);
      if (!m) throw new Error(`${file}: no function or pattern ${name}`);
      text = `const ${name} = ${m[1]};`;
    }
    const js = ts.transpileModule(`${text}\nmodule.exports = ${name};`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: { exports: unknown } = { exports: undefined };
    new Function('module', js)(mod);
    return mod.exports as T;
  }

  /** Each variant of each shape: the hook's text, each named function alone, and the whole result. */
  function eachVariant(shapes: Array<[string, string]>, check: (t: string, label: string, variant: string) => void): void {
    for (const [name, text] of shapes) {
      it(`${name}: the hook's text, each function alone and the whole result`, () => {
        for (const [variant, make] of VARIANTS) check(make(text), `${name}, ${variant}`, variant.replace(/\W/g, ''));
      });
    }
  }

  const ASCII = /^[\x00-\x7f]*$/;

  describe('PHP', () => {
    const phpCodeOnly = privateOf<(s: string) => string>('php.ts', 'phpCodeOnly');
    const HEAD_200 = `<?php $a = <<<L${'x'.repeat(195)}\nbody $b{0}\nL${'x'.repeat(195)};\n$c{1};\n`;
    const HEAD_201 = `<?php $a = <<<L${'x'.repeat(196)}\nbody $b{0}\nL${'x'.repeat(196)};\n$c{1};\n`;
    const SHAPES: Array<[string, string]> = [
      ['each offset form', '<?php\nfunction f($s) {\n  return $s{0} . $this->name{1} . $a->b{$i + 1} . $_x9{2};\n}\nfunction g() { return h(); }\n'],
      ['a nested offset, and one inside a turned pair', '<?php\nfunction f($a, $b) { return $a{$b{0}} . $a{ $b{1} + $c{2} }; }\n'],
      ['${x}, {$x} and $o->{$n} are left', '<?php\nfunction f($o, $n) { return "${x}" . "{$x}" . $o->{$n} . ${x} . $$x{0}; }\n'],
      ['an offset with no pair', '<?php\nfunction f($s) { return $s{0; }\nfunction g($t) { return $t{1}; }\n'],
      ['offsets in strings, comments and heredocs', "<?php\n$a = '$s{0}'; $b = \"$t{0}\"; $c = `$u{0}`;\n// $v{0}\n# $w{0}\n/* $x{0} */\n$d = <<<EOT\n$y{0}\nEOT;\n$e = <<<'N'\n$z{0}\nN;\nreturn $q{0};\n"],
      ['inline HTML around PHP blocks', '<p>$a{0}</p><?php $b{0}; ?><p>$c{0}</p><? $d{1} ?><?= $e{2} ?>tail $f{3}'],
      ['a #[ attribute and a # comment', '<?php\n#[A($s{0})]\nfunction f($s) { # $t{0}\n  return $s{1}; }\n'],
      ['a comment ended by ?>', '<?php // $a{0} ?> $b{0} <?php $c{0}; # x ?> $d{0}'],
      ['a block comment never closed', '<?php $a{0}; /* $b{0} '],
      ['a string never closed, a backslash last', '<?php $a{0}; "$b{0}\\'],
      ['a heredoc never closed', '<?php $a{0}; <<<EOT\n$b{0}\n'],
      ['heredoc labels: EOT; EOT) EOTS and an indented end', '<?php\n$a = <<<EOT\n$b{0}\nEOTS\n  EOT)\n;$c{0};\n$d = <<<"E"\r\n$e{0}\nE;\n'],
      ['a heredoc inside a heredoc', '<?php\n$a = <<<OUT\n{${<<<IN\n$x{0}\nIN}}\nOUT;\n$y{0};\n'],
      ['an end label after a CR, U+2028 and U+2029', '<?php\n$a = <<<E\nx\rE;\n$b{0};\n$c = <<<F\ny F;\u2028F;\n$d{0};\n$e = <<<G\nz\u2029G;\n$f{0};\n'],
      ['<<< that opens no heredoc', '<?php $a = 1 <<<2; $b{0}; <<<"L\'\n$c{0}"; <<< L x\n$d{0};\n'],
      ['a heredoc head of 200 units', HEAD_200],
      ['a heredoc head of 201 units', HEAD_201],
      ['pairs and wide characters around offsets', '<?php\n// 😀 é\nfunction f($s) { return $s{0} . "😀{$s}" . $s{\'é\'}; }\n$𝒳{0};\n'],
      ['a brace before an offset closes nothing', '<?php } } $a{ } }\n'],
      ['nothing to rewrite', '<?php\nfunction f($s) { return $s[0]; }\n'],
      ['only an offset', '$a{'],
      ['empty', ''],
    ];

    eachVariant(SHAPES, (t, label, variant) => {
      assertHookParity('php', 'src/a.php', t, label);
      expect(step('php_code_only', t), `${label}: phpCodeOnly`).toBe(phpCodeOnly(t));
      expect(step('php_brace_offsets_as_brackets', t), `${label}: phpBraceOffsetsAsBrackets`).toBe(hook('php', 'src/a.php', t));
      assertRouteParity(`src/${variant}/a.php`, t, 'php', false);
    });

    for (const name of ['preparse-offsets.php', 'torture.php', 'TortureHtml.php', 'broken-shapes.php', 'broken-wide.php', 'broken-template.php']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('php', `src/${name}`, t, `${name}, ${variant}`);
          expect(step('php_code_only', t), `${name}, ${variant}: phpCodeOnly`).toBe(phpCodeOnly(t));
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'php', false);
        }
      });
    }

    it('the offsets fixture changes under the hook and is read by the kernel', () => {
      const text = fixture('preparse-offsets.php');
      expect(hook('php', 'src/x.php', text)).not.toBe(text);
      expect(tryKernelExtract('src/preparse-offsets.php', text, 'php')).not.toBeNull();
      expect(tryKernelExtract('src/one.php', SHAPES[0]![1], 'php')).not.toBeNull();
    });
  });

  describe('Swift', () => {
    const COMPOSITION_HEAD = privateOf<RegExp>('swift.ts', 'COMPOSITION_HEAD');
    const COMPOSITION_CONTINUATION = privateOf<RegExp>('swift.ts', 'COMPOSITION_CONTINUATION');
    const SHAPES: Array<[string, string]> = [
      ['a typealias continued on two lines', 'class Store {\n    typealias Client = A.Client\n      & B.Client\n      & C.Client\n    func f() { g() }\n}\n'],
      ['let and var heads, with attributes and modifiers', 'struct S {\n  @MainActor private(set) var a: any P\n    & Q\n  @A.b(c d) @E lazy var b: R\n    & S\n  static let c: T\n    & U\n  func f() { g() }\n}\n'],
      ['a head the pattern backtracks into', 'struct S {\n  @Alet x: A\n    & B\n  @A(x)lazy var y: C\n    & D\n  @alazy let z: E\n    & F\n}\n'],
      ['heads that are none', 'struct S {\n  letter = a\n    & b\n  private (set) var x: A\n    & B\n  return a\n    & b\n  @A(c let x: A\n    & B\n}\n'],
      ['each end of the line above', 'struct S {\n  var a: A>\n    & B\n  var b: A)\n    & B\n  var c: A]\n    & B\n  var d: A?\n    & B\n  var e: A!\n    & B\n  var f: a_1\n    & B\n  var g = a +\n    & B\n  var h: A // c\n    & B\n}\n'],
      ['a top-level declaration is left', 'typealias X = A\n    & B\nlet y: C\n  & D\n'],
      ['&&, &+ and inout & are no continuation', 'func f() {\n  let ok = a\n    && b\n  let n = x\n    &+ y\n  foo(\n    &z)\n  let m = q\n    &r\n}\n'],
      ['the gap after & and what follows it', 'struct S {\n  let a: A\n    &\tB\n  let b: A\n    & \n  let c: A\n    & \u00a0C\n  let d: A\n    &  \t D\n}\n'],
      ['a run whose line above was changed', 'struct S {\n  let a: A\n  & B // c\n  & C\n  let d: D\n  & E\n  & F\n  & G\n}\n'],
      ['the first line a continuation', '  & A\n  & B\nstruct S {}\n'],
      ['a CR, U+2028 and a no-break space in a head', 'struct S {\n  var\r\n    & B\n  let\u2028x: A\n    & B\n  var\u00a0x: A\n    & B\n  var\u0085x: A\n    & B\n}\n'],
      ['pairs and wide characters', 'struct 𝒳 {\n  let a: 😀A\n    & 😀\n  let b: A😀\n    & B\n  let é: A\n    & B\n}\n'],
      ['nothing to rewrite', 'struct S {\n  let a = b & c\n}\n'],
      ['empty', ''],
    ];

    eachVariant(SHAPES, (t, label, variant) => {
      assertHookParity('swift', 'src/A.swift', t, label);
      expect(step('join_swift_composition_continuations', t), `${label}: joinSwiftCompositionContinuations`).toBe(joinSwiftCompositionContinuations(t));
      for (const line of t.split('\n')) {
        expect(step('composition_head', line), `${label}: COMPOSITION_HEAD on ${JSON.stringify(line)}`).toBe(COMPOSITION_HEAD.test(line));
        const m = COMPOSITION_CONTINUATION.exec(line);
        expect(step('composition_continuation', line), `${label}: COMPOSITION_CONTINUATION on ${JSON.stringify(line)}`).toEqual(m ? [m[1]!.length, m[0].length] : null);
      }
      assertRouteParity(`src/${variant}/A.swift`, t, 'swift', false);
    });

    for (const name of ['preparse-composition.swift', 'torture.swift', 'TortureTry.swift', 'TortureWrappedCalls.swift', 'broken-shapes.swift', 'broken-wide.swift', 'broken-ifdef.swift', 'broken-newer.swift']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('swift', `src/${name}`, t, `${name}, ${variant}`);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'swift', false);
        }
      });
    }

    it('the composition fixture changes under the hook and is read by the kernel', () => {
      const text = fixture('preparse-composition.swift');
      expect(hook('swift', 'src/x.swift', text)).not.toBe(text);
      expect(tryKernelExtract('src/preparse-composition.swift', text, 'swift')).not.toBeNull();
    });
  });

  describe('VB.NET', () => {
    const SHAPES: Array<[string, string]> = [
      ['no final newline, a declaration on the last line', 'Imports System\nModule M\n  Sub F()\n    G()\n  End Sub\nEnd Module'],
      ['a declaration on the first line', 'Class A : End Class'],
      ['a final CR', 'Module M\n  Sub F()\n  End Sub\nEnd Module\r'],
      ['a final U+2028', 'Module M\nEnd Module\u2028'],
      ['a final newline already', 'Module M\n  Sub F()\n    G()\n  End Sub\nEnd Module\n'],
      ['characters outside the BMP on the first and the last line', 'Module 𝒳 \' 😀\n  Sub F()\n    G("😀é")\n  End Sub\nEnd Module \' 😀'],
      ['only a comment', "' a comment"],
      ['a parse error at the end', 'Module M\n  Sub F(\nEnd'],
      ['empty', ''],
    ];

    eachVariant(SHAPES, (t, label, variant) => {
      assertHookParity('vbnet', 'src/A.vb', t, label);
      expect(step('ensure_trailing_newline', t), `${label}: ensureTrailingNewline`).toBe(ensureTrailingNewline(t));
      assertRouteParity(`src/${variant}/A.vb`, t, 'vbnet', false);
    });

    for (const name of ['Torture.vb', 'TortureTopLevel.vb', 'broken-shapes.vb', 'broken-wide.vb']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('vbnet', `src/${name}`, t, `${name}, ${variant}`);
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'vbnet', false);
        }
      });
    }

    it('a file with no final newline is read by the kernel, its last line and the line the hook added counted', () => {
      for (const text of [SHAPES[0]![1], SHAPES[5]![1]]) {
        const r = tryKernelExtract('src/Last.vb', text, 'vbnet');
        expect(r, 'read by the kernel').not.toBeNull();
        const file = r!.nodes.find((n) => n.kind === 'file')!;
        expect(file.endLine).toBe(text.split('\n').length + 1);
        expectSame('last line', r!, reference('src/Last.vb', text, 'vbnet'));
      }
    });
  });

  describe('COBOL', () => {
    const terminateSqlIncludes = privateOf<(s: string) => string>('cobol.ts', 'terminateSqlIncludes');
    const marker = privateOf<RegExp>('cobol.ts', 'marker');
    /** The free-format test as the reference makes it: the first line the marker matches, and its indent. */
    const decidingLine = (t: string): [number, number] | null => {
      const lines = t.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const m = marker.exec(lines[i]!);
        if (m) return [i, m[1]!.length];
      }
      return null;
    };
    const SHAPES: Array<[string, string]> = [
      ['a free-format program', 'IDENTIFICATION DIVISION.\nPROGRAM-ID. FREE.\nDATA DIVISION.\nWORKING-STORAGE SECTION.\n01 WS-A PIC X.\n\nPROCEDURE DIVISION.\nMAIN-PARA.\n    CALL "SUB" USING WS-A\n    STOP RUN.\n'],
      ['a fixed-format program is not shifted', '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. FIXED.\n       PROCEDURE DIVISION.\n       MAIN-PARA.\n           CALL "SUB"\n           STOP RUN.\n'],
      ['sequence numbers decide nothing', '000100 IDENTIFICATION DIVISION.\n000200 PROGRAM-ID. SEQ.\n000300 PROCEDURE DIVISION.\n000400 MAIN-PARA.\n000500     STOP RUN.\n'],
      ['each marker, in either case and indented under 7', '\n  id\tdivision.\nPROGRAM-ID. A.\nPROCEDURE DIVISION.\nP.\n    STOP RUN.\n'],
      ['a level number decides', ' 01 WS-A PIC X.\n 05 WS-B PIC X.\n'],
      ['a level number with no letter after it decides nothing', '01 1\n       PROGRAM-ID. A.\n'],
      ['PROGRAM-ID needs a boundary', 'PROGRAM-IDX\nPROGRAM-ID_\n       PROGRAM-ID. A.\n'],
      ['letters outside ASCII are no marker', '\u212aeep\nID DIVI\u017fION.\nPROGRAM-\u0130D.\n\u0131DENTIFICATION DIVISION.\n       PROGRAM-ID. A.\n'],
      ['wide spaces in a marker', 'ID\u00a0DIVISION.\nPROGRAM-ID. A.\n'],
      ['U+0085 is no space', 'ID\u0085DIVISION.\n       PROGRAM-ID. A.\n'],
      ['lines of only a CR are shifted', 'IDENTIFICATION DIVISION.\r\n\r\nPROGRAM-ID. A.\r\n\r\r\n'],
      ['a tab before the marker', '\tPROGRAM-ID. A.\n\tPROCEDURE DIVISION.\n'],
      ['an indent of exactly 7 is fixed', '       PROGRAM-ID. A.\n'],
      ['DB2 includes in a fixed-format program', '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. DB2.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n           EXEC SQL INCLUDE SQLCA END-EXEC\n           EXEC SQL INCLUDE B END-EXEC   \n           EXEC SQL INCLUDE C END-EXEC.\n           EXEC SQL INCLUDE D END-EXEC  .\n           exec sql include e-1 end-exec\n           EXEC SQL INCLUDE F END-EXEC\t\n       01  WS-A PIC X.\n       PROCEDURE DIVISION.\n           STOP RUN.\n'],
      ['an include with sequence numbers', '000100     EXEC SQL INCLUDE A END-EXEC\n000200EXEC SQL INCLUDE B END-EXEC\n00030 EXEC SQL INCLUDE C END-EXEC\n'],
      ['an include on a line that ends in CRLF', '       PROGRAM-ID. A.\n EXEC SQL INCLUDE A END-EXEC\r\n EXEC SQL INCLUDE B END-EXEC \r\n EXEC SQL INCLUDE C END-EXEC\r'],
      ['an include that is no match', ' EXEC SQL INCLUDE A END-EXEC\r\r\n EXEC SQL INCLUDE A END-EXEC\rX\n EXEC SQL INCLUDE A END-EXECX\n EXEC SQL INCLUDE END-EXEC\n EXEC SQL INCLUDE X.Y END-EXEC\nEXEC SQL INCLUDE A END-EXEC\n EXEC SQL INCLUDE é END-EXEC\n'],
      ['an include over wide spaces', ' EXEC\u00a0SQL\u2028INCLUDE\ufeffA-$#@9\rEND-EXEC\n EXEC SQL INCLUDE A END-EXEC END-EXEC \u00a0.\n'],
      ['includes in a free-format program', 'IDENTIFICATION DIVISION.\nPROGRAM-ID. A.\nDATA DIVISION.\nWORKING-STORAGE SECTION.\n    EXEC SQL INCLUDE SQLCA END-EXEC\n    EXEC SQL INCLUDE B END-EXEC.\nPROCEDURE DIVISION.\n    STOP RUN.'],
      ['characters outside the BMP on the first and the last line', 'PROGRAM-ID. A. *> 😀\nDATA DIVISION.\nWORKING-STORAGE SECTION.\n01 WS-A PIC X(4) VALUE "😀é".\nPROCEDURE DIVISION.\n    DISPLAY "😀" WS-A.'],
      ['no marker at all', 'MOVE A TO B.\n'],
      ['empty', ''],
    ];

    eachVariant(SHAPES, (t, label, variant) => {
      assertHookParity('cobol', 'src/a.cob', t, label);
      expect(step('cobol_deciding_line', t), `${label}: the deciding line`).toEqual(decidingLine(t));
      expect(step('cobol_deciding_line_bytes', t), `${label}: the deciding line on bytes`).toEqual(decidingLine(t));
      expect(step('terminate_sql_includes', t), `${label}: terminateSqlIncludes`).toBe(terminateSqlIncludes(t));
      assertRouteParity(`src/${variant}/a.cob`, t, 'cobol', false);
    });

    for (const name of ['preparse-sql-includes.cbl', 'preparse-free-includes.cob', 'torture-free.cob', 'broken-free.cob', 'torture.cbl', 'torture-programs.cbl', 'torture-data.cpy', 'torture-proc.cpy', 'broken-shapes.cbl', 'broken-wide.cbl']) {
      it(`fixture ${name}`, () => {
        const text = fixture(name);
        for (const [variant, make] of VARIANTS) {
          const t = make(text);
          assertHookParity('cobol', `src/${name}`, t, `${name}, ${variant}`);
          expect(step('terminate_sql_includes', t), `${name}, ${variant}: terminateSqlIncludes`).toBe(terminateSqlIncludes(t));
          assertRouteParity(`src/${variant.replace(/\W/g, '')}/${name}`, t, 'cobol', false);
        }
      });
    }

    it('fixture cobol-surrogate-cut.cbl: the hook\'s text (its signature cut through a pair is stored as U+FFFD, kernel-cobol-parity.test.ts)', () => {
      const text = fixture('cobol-surrogate-cut.cbl');
      for (const [variant, make] of VARIANTS) {
        const t = make(text);
        assertHookParity('cobol', 'src/cobol-surrogate-cut.cbl', t, `cobol-surrogate-cut.cbl, ${variant}`);
        expect(step('terminate_sql_includes', t), variant).toBe(terminateSqlIncludes(t));
      }
    });

    it('the include and free-format fixtures change under the hook and are read by the kernel, every line and column the reference\'s', () => {
      for (const name of ['preparse-sql-includes.cbl', 'preparse-free-includes.cob']) {
        const text = fixture(name);
        expect(hook('cobol', `src/${name}`, text), name).not.toBe(text);
        const r = tryKernelExtract(`src/${name}`, text, 'cobol');
        expect(r, name).not.toBeNull();
        expectSame(name, r!, reference(`src/${name}`, text, 'cobol'));
      }
      // A free-format file: every column is the reference's, seven on from the text as written.
      const free = SHAPES[18]![1];
      const r = tryKernelExtract('src/wide.cob', free, 'cobol');
      expect(r, 'read by the kernel').not.toBeNull();
      expectSame('outside the BMP', r!, reference('src/wide.cob', free, 'cobol'));
    });
  });

  describe('the parse budget of a text a hook made longer (VB.NET, COBOL)', () => {
    /** A VB.NET module of exactly `n` units with no final newline. */
    const vbOfLength = (n: number): string => {
      const head = 'Module M\n  Sub F()\n    G()\n  End Sub\nEnd Module\n';
      const body = "' padding\n".repeat(Math.floor((n - head.length - 2) / 10));
      const t = head + body + "'";
      return t + 'x'.repeat(n - t.length);
    };
    /** A free-format COBOL program of exactly `n` units; its shift adds 7 units per non-empty line. */
    const cobolOfLength = (n: number, indent = ''): string => {
      const head = `${indent}IDENTIFICATION DIVISION.\n${indent}PROGRAM-ID. BIG.\n${indent}PROCEDURE DIVISION.\n${indent}MAIN-PARA.\n${indent}    STOP RUN.\n`;
      const body = `${indent}*> padding padding\n`.repeat(Math.floor((n - head.length - 40) / (19 + indent.length)));
      const t = head + body + `${indent}*> `;
      return t + 'x'.repeat(n - t.length);
    };

    it('the kernel parses under the budget of the text the hook wrote: the step crossed, and not', () => {
      const kernel = getKernel() as KernelModule;
      const vb = vbOfLength(99_999);
      expect(vb.length).toBe(99_999);
      expect(hook('vbnet', 'src/A.vb', vb).length).toBe(100_000);
      // A budget of 0 for the text as written: the text the hook wrote is one step on, 10,000 ms.
      expect(() => kernel.extractFileAsWritten!('src/A.vb', vb, 'vbnet', 0)).not.toThrow();
      // One unit shorter: the hook's text is under the step, the budget stays 0, and the parse is cancelled.
      expect(() => kernel.extractFileAsWritten!('src/A.vb', vb.slice(1), 'vbnet', 0)).toThrow(/^timeout: the parse ran past its 0ms budget/);
      // A final newline already: nothing changes, the budget stays.
      expect(() => kernel.extractFileAsWritten!('src/A.vb', `${vb}\n`, 'vbnet', 0)).toThrow(/^timeout: the parse ran past its 0ms budget/);
      // A budget at the cap stays the cap; one under it is moved by the step, to the cap at most.
      expect(() => kernel.extractFileAsWritten!('src/A.vb', vb, 'vbnet', 20_000)).not.toThrow();

      const free = cobolOfLength(99_000);
      const shifted = hook('cobol', 'src/a.cob', free);
      expect(free.length).toBe(99_000);
      expect(shifted.length).toBeGreaterThan(100_000);
      expect(() => kernel.extractFileAsWritten!('src/a.cob', free, 'cobol', 0)).not.toThrow();
      // Fixed-format (indented 7): the hook changes nothing, the budget stays 0.
      const fixed = cobolOfLength(99_000, '       ');
      expect(hook('cobol', 'src/a.cob', fixed)).toBe(fixed);
      expect(() => kernel.extractFileAsWritten!('src/a.cob', fixed, 'cobol', 0)).toThrow(/^timeout: the parse ran past its 0ms budget/);
    });

    it('through the route, with a base budget of 0: the result is the reference\'s, which parses under one step more', () => {
      process.env.CODEGRAPH_PARSE_TIMEOUT_MS = '0.5'; // floored: a base of 0 ms
      for (const [filePath, text, language] of [
        ['src/A.vb', vbOfLength(99_999), 'vbnet'],
        ['src/a.cob', cobolOfLength(99_000), 'cobol'],
      ] as const) {
        const routed = kernelCalls(() => tryKernelExtract(filePath, text, language));
        expect(routed.calls.map((c) => c.fn), language).toEqual(['extractFileAsWritten']);
        expect(routed.value, `${language}: read`).not.toBeNull();
        expect(routed.value!.errors.filter((e) => /timed out/.test(e.message)), language).toEqual([]);
        expectSame(language, routed.value!, reference(filePath, text, language));
      }
    });

    it("a timeout's result names the budget the kernel parsed under, and the memo keeps it", () => {
      const kernel = getKernel() as KernelModule;
      const own = kernel.extractFileAsWritten!;
      process.env.CODEGRAPH_PARSE_TIMEOUT_MS = '0.5';
      kernel.extractFileAsWritten = (() => {
        throw new Error('timeout: the parse ran past its 10000ms budget');
      }) as KernelModule['extractFileAsWritten'];
      try {
        const text = vbOfLength(99_999);
        const first = tryKernelExtract('src/T.vb', text, 'vbnet')!;
        expect(first.errors.map((e) => e.message)).toEqual(['Parse timed out after 10000ms']);
        const again = kernelCalls(() => tryKernelExtract('src/T.vb', text, 'vbnet'));
        expect(again.calls).toEqual([]);
        expect(JSON.stringify(again.value!.errors)).toBe(JSON.stringify(first.errors));
        expect(tryKernelExtractRaw('src/T2.vb', text, 'vbnet')).toBeNull();
        expect(tryKernelExtract('src/T2.vb', text, 'vbnet')!.errors.map((e) => e.message)).toEqual(['Parse timed out after 10000ms']);
      } finally {
        kernel.extractFileAsWritten = own;
      }
      // A hoisted file (an older contract) names the route's own budget, whatever the message says.
      withOlderContract(() => {
        const hoisted = kernel.extractFile;
        kernel.extractFile = (() => {
          throw new Error('timeout: the parse ran past its 10000ms budget');
        }) as KernelModule['extractFile'];
        try {
          expect(tryKernelExtract('src/T3.vb', vbOfLength(99_999), 'vbnet')!.errors.map((e) => e.message)).toEqual(['Parse timed out after 10000ms']);
          expect(tryKernelExtract('src/T4.vb', vbOfLength(99_998), 'vbnet')!.errors.map((e) => e.message)).toEqual(['Parse timed out after 0ms']);
        } finally {
          kernel.extractFile = hoisted;
        }
      });
    });
  });
});
