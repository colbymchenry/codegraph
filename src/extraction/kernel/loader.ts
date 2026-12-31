/**
 * Native-kernel loader — finds, loads, and contract-verifies the
 * codegraph-kernel .node addon.
 *
 * The kernel is OPTIONAL everywhere. Every failure mode here (no binary for
 * this platform, dlopen error, ABI/kind-table mismatch) resolves to `null`
 * and the extraction path silently keeps using the wasm pipeline — a missing
 * or stale kernel must never break indexing, only skip the speedup. Set
 * CODEGRAPH_KERNEL_DEBUG=1 to see why a kernel didn't load.
 *
 * Kill switch: CODEGRAPH_KERNEL=0 disables the kernel entirely (checked per
 * call so tests and embedders can flip it at runtime).
 *
 * Search order:
 *   1. CODEGRAPH_KERNEL_PATH — explicit .node path (dev/testing override)
 *   2. <up3>/kernel/codegraph-kernel.node — the release bundle layout
 *      (lib/dist/** next to lib/kernel/; see scripts/build-bundle.sh)
 *   3. <up3>/codegraph-kernel/prebuilds/<platform>-<arch>/codegraph-kernel.node
 *      — from-source runs and tests (staged by scripts/build-kernel.sh)
 *
 * "up3" = three directories above this file, which is the package root both
 * from src/extraction/kernel/ and from dist/extraction/kernel/.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import { NODE_KINDS, EDGE_KINDS } from '../../types';
import { KERNEL_ABI_VERSION, REF_LANGUAGE_IDS, RESOLVE_MEMBERS } from './layout';

/** Raw buffer tables for one file — see layout.ts for the byte layout. */
export interface KernelBuffers {
  meta: Buffer;
  nodes: Buffer;
  edges: Buffer;
  refs: Buffer;
  arena: Buffer;
}

export interface KernelContractInfo {
  abiVersion: number;
  kernelVersion: string;
  nodeKinds: string[];
  edgeKinds: string[];
  languages: string[];
  /**
   * The document kinds the binary reads whole (`extractDocument`): template
   * formats (`svelte`). Apart from `languages`; absent on a binary that
   * reads none, which then leaves every template file to the TypeScript
   * extractor.
   */
  documents?: string[];
  /** The language ids a reference row's language byte names (layout.ts REF_LANGUAGE_IDS). */
  refLanguages: string[];
  /**
   * The language ids whose `preParse` hook the binary applies itself
   * (`extractFileAsWritten`): the route hands it the file's text as written
   * for these, and applies the hook in TypeScript for any other (the hoist).
   * Absent on a binary built before the hooks, which the route then hoists
   * for every language.
   */
  preParse?: string[];
  /**
   * The language ids whose whole file's CommonJS references
   * (`commonJsRequireRefs`) the binary writes itself, after its walker's rows,
   * in `extractFileAsWritten` (never in `extractFile`): for such a file the
   * route and the parse worker's transport read none beside the tables.
   * Absent on a binary built before this, for which both read them as before.
   */
  commonJsRequires?: string[];
  /**
   * The language ids whose methods a file's own macros define
   * (`appendCppMacroMethods`, cpp-macro-methods.ts) the binary mints itself,
   * after its walker's rows, in `extractFileAsWritten` when asked (never in
   * `extractFile`): for such a result the route runs no TypeScript pass.
   * Absent on a binary built before this, for which it runs as before.
   */
  cppMacroMethods?: string[];
  /**
   * The resolution functions the binary answers (`resolveRun`), by the
   * TypeScript reference's name, in the order the binary numbers them; with
   * the members of `ResolutionContext` in the order its callbacks number them
   * (`resolveMembers`) and the unported functions its callbacks name
   * (`resolveHelpers`). Absent on a binary built before resolution, for which
   * the route (src/resolution/kernel-route.ts) runs every reference itself.
   */
  resolve?: string[];
  resolveMembers?: string[];
  resolveHelpers?: string[];
}

export interface KernelGrammarInfo {
  abiVersion: number;
  nodeKindCount: number;
  fieldCount: number;
  nodeKinds: string[];
  fieldNames: string[];
}

/** Input to the cFnPtr extraction sweep: one file's raw text + its struct
 *  node extents (`endLine ?? startLine` applied by the caller). */
export interface CfnptrFileIn {
  text: string;
  structs: { id: string; startLine: number; endLine: number }[];
}

/** Per-file facts from the native cFnPtr extraction sweep — mirror of the
 *  Rust `CfnptrFacts` (see codegraph-kernel/src/cfnptr.rs); semantics match
 *  the JS sweep in src/resolution/c-fnptr-synthesizer.ts. */
export interface CfnptrFactsOut {
  fnPtrTypedefs: string[];
  fnTypeTypedefs: string[];
  structs: { id: string; parsed: boolean; fields: { name: string; index: number; ptr: boolean; type: string }[] }[];
  inlinePtr: boolean;
  inlineTypes: string[];
  inlineTags: string[];
  initTokens: string[];
  arrayElems: string[];
  aliasNames: string[];
  dPairs: string[];
  dispatchFields: string[];
  arrayDispatchNames: string[];
  includes: string[];
}

export interface KernelModule {
  /** Optional OS process creation identity for detecting PID reuse. */
  processBirthIdentity?(pid: number): string | null;
  /**
   * `parseBudgetMs`: how long the native parse may run before it is cancelled,
   * with a `timeout:` error (#3274). An older binary ignores it.
   *
   * `sourceAsWritten`: the file's text before the language's preParse, passed
   * only when preParse changed it and the language's signatures read the
   * source as written (`signatureAsWritten`: Pascal). `content` stays the
   * preParsed text the tree is built from; positions agree between the two
   * in UTF-16 units (every blank is an equal-length replacement), so the
   * kernel reads a signature from it by row and UTF-16 column. Absent, every
   * language extracts exactly as before. An older binary ignores it.
   */
  extractFile(
    filePath: string,
    content: string,
    language: string,
    parseBudgetMs?: number,
    sourceAsWritten?: string
  ): KernelBuffers;
  /**
   * A file from its text AS WRITTEN, for a language of
   * `contractInfo().preParse`: the kernel applies the language's `preParse`
   * hook itself and reads the text it writes, as TreeSitterExtractor does
   * (a re-export's statement read from the text as written where
   * TypeScript's hook says so). The same five buffers as extractFile; a
   * language the binary applies no hook for is an error. Absent on a binary
   * built before the hooks. `parseBudgetBaseMs`: the base the parse budget
   * is scaled from (resolveParseTimeoutMs); given, the kernel scales it by
   * the length of the text the hook wrote, as the reference does (C's hook
   * can change the length), and a `timeout:` names that budget. A binary
   * built before C's hook ignores it and uses `parseBudgetMs`.
   * `writeCommonJsRequires`: append the file's CommonJS references
   * (`commonJsRequireRefs`) after the walker's rows, for a language of
   * `contractInfo().commonJsRequires`. Written on request only: an older
   * route calls with four arguments and reads them beside the tables itself,
   * and an old call shape keeps meaning what it meant.
   * `mintCppMacroMethods`: append the methods a C++ file's own macros define
   * (`appendCppMacroMethods`) after the walker's rows, for a language of
   * `contractInfo().cppMacroMethods`. On request only, for the same reason,
   * and because the reference runs that pass for a whole C++ file alone,
   * never for an Objective-C++ file's C++ part.
   */
  extractFileAsWritten?(
    filePath: string,
    content: string,
    language: string,
    parseBudgetMs?: number,
    parseBudgetBaseMs?: number,
    writeCommonJsRequires?: boolean,
    mintCppMacroMethods?: boolean
  ): KernelBuffers;
  /**
   * A whole document: a file of a template format, by its kind (one of
   * `contractInfo().documents`) and the file's language, the tag the result
   * is decoded with (a Svelte component: kind `svelte`, language `svelte`).
   * The same five buffers as extractFile, under the same guards; a `defer:`
   * error leaves the file to the format's TypeScript extractor. Absent on a
   * binary that reads no document.
   */
  extractDocument?(
    filePath: string,
    content: string,
    kind: string,
    language: string,
    parseBudgetMs?: number
  ): KernelBuffers;
  contractInfo(): KernelContractInfo;
  grammarInfo(language: string): KernelGrammarInfo | null;
  /** Batched cFnPtr extraction sweep (task #5 step 2). OPTIONAL: absent on
   *  older binaries — callers feature-detect and keep their JS path. Throws
   *  (instead of ending the process) if the native scan panics. */
  cfnptrScanFiles?(files: CfnptrFileIn[]): CfnptrFactsOut[];
  /** Native `stripCommentsForRegex(text, 'c')` — differential-oracle hook. */
  cfnptrStripC?(text: string): string;
  /**
   * Test support (docs/design/kernel-error-trees.md): the native tree of
   * `content`, one line per node in pre-order as web-tree-sitter's cursor
   * reports it, parsed as `encoding` 'utf8' or 'utf16', or 'policy' (as
   * extractFile parses it).
   */
  debugTree?(language: string, content: string, encoding: string, parseBudgetMs?: number): string;
  /** Test support: a real panic inside the guards extractFile runs under; throws `kernel panic: …`. */
  debugPanic?(kind: number, parseBudgetMs?: number): void;
  /**
   * The running Node's Unicode version (`process.versions.unicode`), handed
   * over once at load (docs/design/kernel-js-semantics.md): what the kernel
   * reads that depends on the Unicode version follows it, or is refused.
   * OPTIONAL: absent on older binaries. Answers whether the kernel holds
   * that version's tables.
   */
  setUnicodeVersion?(version: string): boolean;
  /**
   * The running `process.versions.v8`, handed over once at load with the
   * Unicode version: the kernel's regular expressions are exact only under
   * the V8 versions their proof has run under, and refuse every pattern
   * under any other. OPTIONAL: absent on older binaries.
   */
  setV8Version?(version: string): boolean;
  /** Test support: set or clear a language's error-tree policy on the calling thread only. */
  debugSetErrorTreePolicy?(language: string, policy?: string): string;
  /** Test support: a language's error-tree policy on the calling thread ('defer', 'ascii', 'all'). */
  debugErrorTreePolicy?(language: string): string;
  /** Test support: set or clear a language's first parse ('utf8', 'utf16': UTF-16 only, under policy All) on the calling thread only. */
  debugSetFirstParse?(language: string, first?: string): string;
  /** Test support: a language's first parse on the calling thread ('utf8', 'utf16'). */
  debugFirstParse?(language: string): string;
  /**
   * Test support: one part of a document read alone, as `new
   * TreeSitterExtractor(filePath, content, language).extract()` returns it,
   * under extractFile's guards; throws the `defer:` that would defer the
   * document holding it.
   */
  debugPart?(filePath: string, content: string, language: string, parseBudgetMs?: number): KernelBuffers;
  /**
   * Test support: one scanner of a document's text, as JSON: `op` names the
   * function of sfc-script.ts it ports (`markupElements`, `elementLineRanges`,
   * `scriptElements`, `scriptOrStyleElements`, `blockLineRanges`,
   * `isJavaScriptBlock`, `scriptLanguage`, `astroFrontmatterEnd`, `basename`)
   * or a part's hook (`preParseHook`, `commonJsRequireRefs`), `arg` its
   * second argument.
   */
  debugDocument?(op: string, content: string, arg: string): string;
  /**
   * Test support: an Objective-C++ file read as a document of kind `objcpp`
   * with each of its reads answered by the next of `reads`, in order (the
   * merge alone, given its reads' results); throws when it makes more reads.
   */
  debugObjcppReads?(filePath: string, content: string, reads: KernelBuffers[]): KernelBuffers;
  /**
   * Test support: reads `content` as a Svelte document under extractFile's
   * guards and then panics inside them; throws `kernel panic: …`.
   */
  debugDocumentPanic?(content: string, parseBudgetMs?: number): void;
  /**
   * Test support: a language's `preParse` hook alone, as
   * extractFileAsWritten applies it: the text the kernel would parse, null
   * for the text as it is; throws the hook's `defer:` or, for a language
   * the binary applies no hook for, an error.
   */
  debugPreParse?(language: string, filePath: string, text: string): string | null;
  /**
   * Test support: one named function of a hook alone, as JSON (a text as a
   * string, a test as a boolean): `name` the reference function's in snake
   * case (`blank_flow_syntax`, `blank_export_type_star`,
   * `blanks_export_type_star`, `blank_variance_annotations`,
   * `has_flow_pragma`, `export_type_star_hint`, `variance_hint`,
   * `blank_csharp_preprocessor_directives`; `may_change`, the cheap test,
   * with `arg` the language, a newline and the path), `arg` its second
   * argument (a path).
   */
  debugPreParseStep?(name: string, text: string, arg: string): string;
  /**
   * Test support: the milliseconds one application of a language's hook
   * takes inside the kernel (the least of `repeat` runs; the N-API crossing
   * of the text not included), for measuring the hook alone.
   */
  debugPreParseTime?(language: string, filePath: string, text: string, repeat: number): number;
  /**
   * Test support: the budget extractFileAsWritten scales from a base for a
   * text of `contentLength` units, to pin it against resolveParseBudgetMs.
   */
  debugScaledParseBudget?(baseMs: number, contentLength: number): number;
  /**
   * Test support: the milliseconds one pass of C's hook takes alone (the
   * least of `repeat` runs), for measuring a pass against its TypeScript
   * function.
   */
  debugPreParseStepTime?(name: string, text: string, arg: string, repeat: number): number;
  /**
   * Test support: `[milliseconds, references]` of the kernel's pass over a
   * whole file's CommonJS references (the first test, the conversion, the
   * comment stripper and the scan; the least of `repeat` runs), for
   * measuring it against `commonJsRequireRefs`. `debugPreParseStep` takes
   * `common_js_require_refs` (the references as JSON, `arg` the language, a
   * newline and the path) and `includes_require` (the first test).
   */
  debugCommonJsRequiresTime?(language: string, text: string, repeat: number): number[];
  /**
   * Resolution (src/resolution/kernel-route.ts): hand over the reference the
   * next runs of a session are for; run a ported function for it, reading the
   * context through `host`; forget a session. Absent on a binary built before
   * resolution.
   */
  /** A new session or view id, unique in the process. */
  resolveNewId?(): number;
  resolveBegin?(
    session: number,
    fromNodeId: string,
    referenceName: string,
    referenceKind: string,
    line: number,
    column: number,
    filePath: string,
    language: string,
    candidates?: string[],
    rowId?: number,
    nameTail?: string
  ): number;
  resolveRun?(
    session: number,
    serial: number,
    keeps: boolean,
    view: number,
    textView: number,
    epoch: number,
    generation: number,
    presence: number,
    id: number,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): Buffer;
  resolveEndSession?(session: number): void;
  /** Move a session to an epoch and generation now, freeing what they end. */
  resolveSessionEpoch?(session: number, epoch: number, generation: number): void;
  /** Test support: the bytes of the answers the calling thread's sessions keep. */
  debugResolveKeptBytes?(): number;
  /** Test support: how many answers a session keeps, `[epoch-long, generation-long]`. */
  debugResolveSession?(session: number): number[];
  /** Test support: a ported function on a context given as data (JSON), no callback. */
  debugResolveRunOnData?(id: number, reference: string, context: string): Buffer;
  /** Test support: members of a context called by name through the callbacks, the answers as JSON. */
  debugResolveMembers?(
    presence: number,
    calls: string,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): string;
  /** Test support: one helper of a ported function alone, as JSON. */
  debugResolveStep?(name: string, text: string, arg: string): string;
  /** Test support: one step of a ported module on a packed node list, import mappings (JSON) or a text (UTF-16), the answers as text. */
  debugResolveLookup?(name: string, data: Buffer, arg: string): string;
  /**
   * Run a string-form function (`routedStrings`: up to three strings and a
   * context, answering a string or null), reading the context through `host`.
   * The record: a tag (0 null, 1 a string, 5 defer), the string or reason,
   * then the effects the port returned.
   */
  resolveRunStrings?(
    session: number,
    keeps: boolean,
    view: number,
    textView: number,
    epoch: number,
    generation: number,
    presence: number,
    id: number,
    a: string,
    b: string,
    c: string,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): Buffer;
  /**
   * Run a JSON-form function (the rest of the import resolver, `routedJson` in kernel-route.ts) with its
   * arguments past the reference and the context as a JSON list: `serial` the
   * hand-over of a function of a reference, 0 for one of none. The record:
   * a tag (0 a value, 1 `undefined`, 5 defer), the JSON or the reason, the effects.
   */
  resolveRunJson?(
    session: number,
    serial: number,
    keeps: boolean,
    view: number,
    textView: number,
    epoch: number,
    generation: number,
    presence: number,
    id: number,
    args: string,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): Buffer;
  /** Test support: the rest of the import resolver's branch counts since the last read (read and reset), when `CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1` was set at load; `{}` otherwise. */
  debugResolveRestBranches?(): string;
  /** Test support (the rest of the import resolver): the functions on a context given as data, call after call (see lib.rs). */
  debugResolveRestOnData?(context: string, calls: string): string;
  /** Test support (the rest of the import resolver): the milliseconds those calls take on data, `[ms, answers]`. */
  debugResolveRestTime?(context: string, calls: string): number[];
  /** The reference dropped the import resolver's memos of a context object (`clearImportResolverMemos`). */
  resolveDropImportMemos?(session: number, view: number): void;
  /** The resolver dropped every view of a session but its own context (`clearCaches`). */
  resolveDropImportMemosExcept?(session: number, keepView: number): void;
  /** Test support: a session's import memos, `[views, keys, bytes]`. */
  debugResolveImportMemoSize?(session: number): number[];
  /** Test support: how many views of a session hold the import resolver's memos. */
  debugResolveImportMemoViews?(session: number): number;
  /** Check mode, before the reference's run: a journal frame opens on the session's import memos. */
  resolveCheckBegin?(session: number): void;
  /** Check mode, after the reference's run: the import-path memo entries it made are taken out. */
  resolveCheckSwap?(session: number): void;
  /** Check mode, after the kernel's run: the entries taken out come back (`keepReference`) or go. */
  resolveCheckEnd?(session: number, keepReference: boolean): void;
  // The gate form (`routedGate`) and the seam gates' memos.
  /**
   * Run a gate (`routedGate`: a function of a resolved result, the reference
   * and a context) on the result's target, confidence and `resolvedBy`, for
   * the session's current reference. The record: a tag (0 keep, 1 null, 6 a
   * retarget, 5 defer), then the retarget's id, flags, confidence and
   * `resolvedBy`, or the reason; then the writes and the effects.
   */
  resolveRunGate?(
    session: number,
    serial: number,
    keeps: boolean,
    view: number,
    textView: number,
    epoch: number,
    generation: number,
    presence: number,
    id: number,
    targetNodeId: string,
    confidence: number,
    resolvedBy: string,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): Buffer;
  /** The reference dropped one gate module's memos of a context object (`mask`: 1 type parameters, 2 Python overloads, 4 Swift types). */
  resolveDropSeamMemos?(session: number, view: number, mask: number): void;
  /** The resolver let go of every view of a session but its own context: their seam memos go. */
  resolveDropSeamMemosExcept?(session: number, keepView: number): void;
  /** Test support: how often each branch of the seam gates answered on this thread, JSON; `reset` starts again. */
  debugResolveSeamBranches?(reset: boolean): string;
  /** Count the seam gates' branches on the calling thread (off by default). */
  resolveSeamBranchCounting?(on: boolean): void;
  /** Test support: each view's seam memo entries, JSON `[[view, [typeParameters, python, swift]], …]`. */
  debugResolveSeamMemoSizes?(session: number): string;
  /** Test support: a gate on a context given as data, a list of `[reference, result]` calls on one context; the answers as JSON. */
  debugResolveGateOnData?(id: number, calls: string, context: string): string;
  /** Test support: a seam gates' leaf (`swiftExtendedConformances`, `isSwiftExtension`, `typeParametersInScope`) on data, a JSON list of node ids on one context. */
  debugResolveLeafOnData?(name: string, ids: string, context: string): string;
  /** Test support: override filters (override_parameters.rs) run through a host context or on data. */
  debugResolveOverrideFilterNew?(): number;
  debugResolveOverrideFilterCall?(
    id: number,
    presence: number,
    nodes: Buffer,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): string;
  debugResolveOverrideFilterDrop?(id: number): number[];
  debugResolveOverrideFilterOnData?(context: string, calls: string): string;
  // ---- pascal-scope.ts ----
  /** A Pascal call of a view deferred: the view is marked (its later calls defer); with `exportHistory`, its history memos as JSON. */
  resolvePascalHandOver?(session: number, view: number, exportHistory: boolean): string;
  /** The reference dropped the Pascal scope's memos of a context object (`clearPascalScopeMemos`). */
  resolveDropPascalMemos?(session: number, view: number): void;
  /** The resolver dropped every view of a session but its own context: their Pascal memos go. */
  resolveDropPascalMemosExcept?(session: number, keepView: number): void;
  /** Test support: per view of a session, the entries its Pascal memos hold, JSON `[[view, entries], …]`. */
  debugResolvePascalMemos?(session: number): string;
  /** Proof support: the branches the Pascal port answered through on this thread since the last call, JSON (then reset). */
  debugResolvePascalBranches?(): string;
  /** `gatePascalCall` in the kernel for the session's current reference (a debug step beside the route's `resolveRunGate`: the test file's and the replay's tool), JSON. */
  debugResolvePascalGate?(
    session: number,
    serial: number,
    keeps: boolean,
    view: number,
    textView: number,
    epoch: number,
    generation: number,
    presence: number,
    result: string,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): string;
  /** Test support: `resolveViaImport`'s memos of a session, `[views holding any, entries]`. */
  debugResolveViaMemoSize?(session: number): number[];
  /** Test support: the keys of `resolveViaImport`'s keyed memos per view of a session, JSON `[[view, [key, …]], …]`. */
  debugResolveViaMemoKeys?(session: number): string;
  /** Test support: what a run that defers does to a view's memos (its import-path entries out, its `ViaMemos` dropped). */
  debugResolveMemoRollback?(session: number, view: number): void;
  /** Test support: `resolveViaImport` on a context given as data, one reference after another; the answers as JSON. */
  debugResolveViaImportOnData?(context: string, refs: string): string;
  /** Test support: the milliseconds `resolveViaImport` takes on a context given as data, `[ms, resolved]`. */
  debugResolveViaImportTime?(context: string, refs: string): number[];
  /** Test support: what a ported caller reaches for `context.resolveModuleFile`, as JSON. */
  debugResolveModuleFileViaPort?(
    session: number,
    keeps: boolean,
    view: number,
    textView: number,
    epoch: number,
    generation: number,
    presence: number,
    a: string,
    b: string,
    c: string,
    host: (code: number, a: string | null, b: string | null, c: string | null) => unknown
  ): string;
  /** Test support: `resolveImportPath` on a context given as data, one call after another; the answers as JSON. */
  debugResolveImportPathOnData?(context: string, calls: string): string;
  /** Test support: the milliseconds the port takes for the calls on a context given as data, and its non-null answers. */
  debugResolveImportPathTime?(context: string, calls: string): number[];
  /** Test support: one function of Node's `path` in the kernel (jspath.rs) on argument lists given as JSON. */
  debugJsPath?(flavour: string, func: string, cases: string, cwd: string, drives: string, isWindows: boolean, unicode: string): string;
}

const debugEnabled = () => process.env.CODEGRAPH_KERNEL_DEBUG === '1';
function debug(msg: string): void {
  if (debugEnabled()) process.stderr.write(`[codegraph-kernel] ${msg}\n`);
}

/** Languages the loaded binary supports (contract-verified). Empty when no kernel. */
let kernelLanguages: ReadonlySet<string> = new Set();
/** Documents (template formats) the loaded binary reads whole. Empty when no kernel or none. */
let kernelDocuments: ReadonlySet<string> = new Set();
/** Languages whose preParse hook the loaded binary applies itself. Empty when no kernel or none. */
let kernelPreParse: ReadonlySet<string> = new Set();
/** Languages whose whole file's CommonJS references the loaded binary writes itself. Empty when no kernel or none. */
let kernelCommonJs: ReadonlySet<string> = new Set();
/** Languages whose macro-defined methods the loaded binary mints itself. Empty when no kernel or none. */
let kernelMacroMethods: ReadonlySet<string> = new Set();
/** The resolution functions the loaded binary answers, by name, to the id `resolveRun` takes. */
let kernelResolve: ReadonlyMap<string, number> = new Map();
/** The unported functions the loaded binary's callbacks name, in their order. */
let kernelResolveHelpers: readonly string[] = [];
/** undefined = not attempted yet; null = attempted and unavailable. */
let cached: KernelModule | null | undefined;

function candidatePaths(): string[] {
  const candidates: string[] = [];
  if (process.env.CODEGRAPH_KERNEL_PATH) candidates.push(process.env.CODEGRAPH_KERNEL_PATH);
  const packageRoot = path.resolve(__dirname, '..', '..', '..');
  candidates.push(path.join(packageRoot, 'kernel', 'codegraph-kernel.node'));
  candidates.push(
    path.join(
      packageRoot,
      'codegraph-kernel',
      'prebuilds',
      `${process.platform}-${process.arch}`,
      'codegraph-kernel.node'
    )
  );
  return candidates;
}

/**
 * Verify the binary speaks our wire contract: same ABI version and byte-equal
 * NodeKind/EdgeKind tables (kinds cross the boundary as indexes into these),
 * and the same table of the language ids a reference row names.
 */
function verifyContract(mod: KernelModule, from: string): boolean {
  const info = mod.contractInfo();
  if (info.abiVersion !== KERNEL_ABI_VERSION) {
    debug(`${from}: ABI ${info.abiVersion} != expected ${KERNEL_ABI_VERSION} — ignoring kernel`);
    return false;
  }
  const sameTable = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  if (!sameTable(info.nodeKinds, NODE_KINDS) || !sameTable(info.edgeKinds, EDGE_KINDS)) {
    debug(`${from}: NodeKind/EdgeKind tables differ from src/types.ts — ignoring kernel`);
    return false;
  }
  if (!Array.isArray(info.refLanguages) || !sameTable(info.refLanguages, REF_LANGUAGE_IDS)) {
    debug(`${from}: the reference language table differs from layout.ts — ignoring kernel`);
    return false;
  }
  return true;
}

/**
 * Load (once per process) and return the kernel module, or null when
 * unavailable. The kill switch is NOT checked here — callers route through
 * `kernelAvailable()` / `tryKernelExtract()` which check it per call.
 */
export function getKernel(): KernelModule | null {
  if (cached !== undefined) return cached;
  cached = null;
  for (const candidate of candidatePaths()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      // createRequire: works identically from CJS output and future ESM.
      const req = createRequire(__filename);
      const mod = req(candidate) as KernelModule;
      if (typeof mod.extractFile !== 'function' || typeof mod.contractInfo !== 'function') {
        debug(`${candidate}: missing expected exports — ignoring`);
        continue;
      }
      if (!verifyContract(mod, candidate)) continue;
      // Before anything can use the binary: the kernel's answers that depend
      // on this Node's Unicode and V8 versions follow them, or are refused
      // (set once per process; the same values from every thread that loads it).
      if (typeof mod.setUnicodeVersion === 'function') mod.setUnicodeVersion(process.versions.unicode ?? '');
      if (typeof mod.setV8Version === 'function') mod.setV8Version(process.versions.v8 ?? '');
      const info = mod.contractInfo();
      kernelLanguages = new Set(info.languages);
      kernelDocuments = new Set(Array.isArray(info.documents) ? info.documents : []);
      kernelPreParse = new Set(
        Array.isArray(info.preParse) && typeof mod.extractFileAsWritten === 'function' ? info.preParse : []
      );
      // Written only by extractFileAsWritten, so only for a language whose hook it applies.
      kernelCommonJs = new Set(
        Array.isArray(info.commonJsRequires) ? info.commonJsRequires.filter((l) => kernelPreParse.has(l)) : []
      );
      // Minted only by extractFileAsWritten too.
      kernelMacroMethods = new Set(
        Array.isArray(info.cppMacroMethods) ? info.cppMacroMethods.filter((l) => kernelPreParse.has(l)) : []
      );
      // Resolution: only a binary whose context members are numbered as the
      // route numbers them, and that has the three exports.
      const membersAgree =
        Array.isArray(info.resolveMembers) &&
        info.resolveMembers.length === RESOLVE_MEMBERS.length &&
        info.resolveMembers.every((m, i) => m === RESOLVE_MEMBERS[i]);
      kernelResolve = new Map(
        Array.isArray(info.resolve) && membersAgree && typeof mod.resolveBegin === 'function' && typeof mod.resolveRun === 'function' &&
          typeof mod.resolveNewId === 'function'
          ? info.resolve.map((name, id) => [name, id] as const)
          : []
      );
      kernelResolveHelpers = kernelResolve.size > 0 && Array.isArray(info.resolveHelpers) ? info.resolveHelpers : [];
      debug(
        `loaded ${candidate} (languages: ${[...kernelLanguages].join(', ')}; documents: ${[...kernelDocuments].join(', ') || 'none'}; ` +
          `preParse: ${[...kernelPreParse].join(', ') || 'none'}; commonJsRequires: ${[...kernelCommonJs].join(', ') || 'none'})`
      );
      cached = mod;
      break;
    } catch (err) {
      debug(`${candidate}: failed to load — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return cached;
}

/**
 * True when the kill switch is off, a verified binary is loaded, and it
 * supports `language` (a grammar language it extracts).
 */
export function kernelSupports(language: string): boolean {
  if (process.env.CODEGRAPH_KERNEL === '0') return false;
  return getKernel() !== null && kernelLanguages.has(language);
}

/**
 * True when the kill switch is off, a verified binary is loaded, and it reads
 * documents of `kind` (a template format) whole, through `extractDocument`.
 */
export function kernelReadsDocument(kind: string): boolean {
  if (process.env.CODEGRAPH_KERNEL === '0') return false;
  const kernel = getKernel();
  return kernel !== null && typeof kernel.extractDocument === 'function' && kernelDocuments.has(kind);
}

/**
 * True when the kill switch is off, a verified binary is loaded, and it
 * applies `language`'s `preParse` hook itself (`extractFileAsWritten`), so the
 * route hands it the file's text as written instead of the hook's output.
 */
export function kernelAppliesPreParse(language: string): boolean {
  if (process.env.CODEGRAPH_KERNEL === '0') return false;
  return getKernel() !== null && kernelPreParse.has(language);
}

/**
 * True when the kill switch is off, a verified binary is loaded, and its
 * `extractFileAsWritten` writes the whole file's CommonJS references for
 * `language` itself (`contractInfo().commonJsRequires`), so a file the route
 * hands it as written needs none read beside the tables.
 */
export function kernelWritesCommonJsRequires(language: string): boolean {
  if (process.env.CODEGRAPH_KERNEL === '0') return false;
  return getKernel() !== null && kernelCommonJs.has(language);
}

/**
 * True when the kill switch is off, a verified binary is loaded, and its
 * `extractFileAsWritten` mints the methods a file's own macros define for
 * `language` itself (`contractInfo().cppMacroMethods`), when asked.
 */
export function kernelMintsCppMacroMethods(language: string): boolean {
  if (process.env.CODEGRAPH_KERNEL === '0') return false;
  return getKernel() !== null && kernelMacroMethods.has(language);
}

/**
 * The id `resolveRun` takes for the resolution function `name`, when the kill
 * switch is off and a verified binary answers it; undefined otherwise.
 * (`CODEGRAPH_KERNEL_RESOLVE` is the route's own switch, read there.)
 */
export function kernelResolveId(name: string): number | undefined {
  if (process.env.CODEGRAPH_KERNEL === '0') return undefined;
  if (getKernel() === null) return undefined;
  return kernelResolve.get(name);
}

/**
 * `kernelResolveId` for a caller that has read the kill switch itself (the
 * route reads it once per call: an environment read costs about 165 ns).
 */
export function kernelResolveIdAfterSwitches(name: string): number | undefined {
  if (getKernel() === null) return undefined;
  return kernelResolve.get(name);
}

/** The unported functions the loaded binary's resolution callbacks name, in their order. */
export function kernelResolveHelperNames(): readonly string[] {
  return getKernel() === null ? [] : kernelResolveHelpers;
}

/** Test hook: forget the loaded module so a changed env is re-evaluated. */
export function resetKernelForTests(): void {
  cached = undefined;
  kernelResolve = new Map();
  kernelResolveHelpers = [];
  kernelLanguages = new Set();
  kernelDocuments = new Set();
  kernelPreParse = new Set();
  kernelCommonJs = new Set();
  kernelMacroMethods = new Set();
}
