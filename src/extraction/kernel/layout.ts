/**
 * Native-kernel buffer layout — TS mirror of codegraph-kernel/src/buffers.rs.
 *
 * The kernel returns five Buffers per file: meta, nodes, edges, refs, arena.
 * Rows are fixed-width little-endian; strings are (offset, len) pairs into
 * the UTF-8 arena; `offset === NONE` means "field absent".
 *
 * THIS FILE AND buffers.rs MUST MATCH BYTE FOR BYTE. Any layout change bumps
 * KERNEL_ABI_VERSION on both sides — the loader refuses a version it doesn't
 * know and the extraction path falls back to wasm.
 *
 * NodeKind / EdgeKind / provenance / visibility cross the boundary as indexes
 * into NODE_KINDS / EDGE_KINDS (src/types.ts) and the small tables below, so
 * those array orders are part of the contract (append, never reorder). The
 * loader additionally verifies the kernel's own kind tables against
 * NODE_KINDS/EDGE_KINDS at load time, so a stale .node degrades to the wasm
 * path instead of mis-decoding.
 */

import type { Language } from '../../types';

export const KERNEL_ABI_VERSION = 3;

/** Sentinel for "absent" in u32 slots and string-ref offsets. */
export const NONE = 0xffffffff;

export const META_SIZE = 36;
export const NODE_ROW_SIZE = 96;
export const EDGE_ROW_SIZE = 44;
export const REF_ROW_SIZE = 40;

/** meta byte offsets */
export const META = {
  version: 0, // u8
  nodeCount: 4, // u32
  edgeCount: 8, // u32
  refCount: 12, // u32
  arenaLen: 16, // u32
  errorsOff: 20, // u32 (NONE = no errors)
  errorsLen: 24, // u32
  durationMs: 28, // f64 (kernel-side wall; introspection only)
} as const;

/** node row byte offsets */
export const NODE = {
  kind: 0, // u8 — NODE_KINDS index
  visibility: 1, // u8 — VISIBILITIES index (0 = absent)
  flags: 2, // u16 — (present, value) bit pairs, see FLAG
  startLine: 4, // u32
  endLine: 8, // u32
  startColumn: 12, // u32
  endColumn: 16, // u32
  name: 20, // str
  qualifiedName: 28, // str
  id: 36, // str — kernel-computed node id
  docstring: 44, // str
  signature: 52, // str
  decorators: 60, // str — NUL-joined list
  typeParameters: 68, // str — NUL-joined list
  returnType: 76, // str
  extraJson: 84, // str — JSON of any extra Node props (escape hatch)
  metrics: 92, // u32 — reserved (Arc 3.2 per-node code metrics)
} as const;

/** edge row byte offsets */
export const EDGE = {
  sourceIdx: 0, // u32 (NONE → sourceIdStr)
  targetIdx: 4, // u32 (NONE → targetIdStr)
  kind: 8, // u8 — EDGE_KINDS index
  provenance: 9, // u8 — PROVENANCES index (0 = absent)
  line: 12, // u32 (NONE = absent)
  column: 16, // u32 (NONE = absent)
  metadataJson: 20, // str
  sourceIdStr: 28, // str
  targetIdStr: 36, // str
} as const;

/** ref row byte offsets */
export const REF = {
  fromIdx: 0, // u32 (NONE → fromIdStr)
  kind: 4, // u8 — EDGE_KINDS index, or FUNCTION_REF_CODE
  flags: 5, // u8 — REF_FLAGS bits (v2)
  language: 6, // u8 — REF_LANGUAGES index (v3; 0 = none)
  line: 8, // u32
  column: 12, // u32
  referenceName: 16, // str
  candidates: 24, // str — NUL-joined list
  fromIdStr: 32, // str
} as const;

/** ReferenceKind wire code for the internal-only `function_ref` (#756). */
export const FUNCTION_REF_CODE = 200;

/**
 * Ref-row flag bits (v2). FILE_PATH: the ref carries `filePath` = the
 * extracted file — the ruby/php visitNode hooks set `filePath: ctx.filePath`
 * on their mixin/trait `implements` refs (unlike every other extraction ref,
 * which the store denormalizes); decode re-attaches its own filePath
 * parameter, which is byte-identical.
 */
export const REF_FLAG_FILE_PATH = 1;

/**
 * Ref-row language byte (v3): the `language` a reference carries. A walker's
 * references carry none (0), as the wasm extractors' do. A document's carry
 * the file's own language (1, the decode call's `language`: a Svelte
 * component's template calls and its folded script references are
 * `svelte`), or another language id (a Razor file's `<script>` references
 * are `javascript` or `typescript`, an Objective-C++ file's `cpp` or
 * `objc`): byte {@link REF_LANGUAGE_IDS_FROM} + i is
 * {@link REF_LANGUAGE_IDS}[i]. Apart from {@link REF_FLAG_FILE_PATH}: a
 * reference may carry either alone.
 */
export const REF_LANGUAGE_FILE = 1;
/** The first ref-row language byte of {@link REF_LANGUAGE_IDS}. */
export const REF_LANGUAGE_IDS_FROM = 2;
/**
 * The language ids a reference row can carry, by code. Mirror of
 * `REF_LANGUAGE_IDS` in codegraph-kernel/src/buffers.rs: order is the wire
 * contract, checked against `contractInfo().refLanguages`. Append only: it is
 * every id of `LANGUAGES` (src/types.ts) as of ABI 3, and a language added
 * there later is added here at the end (and in the kernel) before a reference
 * carries it.
 */
export const REF_LANGUAGE_IDS = [
  'typescript', 'javascript', 'tsx', 'jsx', 'arkts', 'python', 'go', 'rust', 'java', 'c', 'cpp', 'csharp', 'razor', 'php',
  'ruby', 'swift', 'kotlin', 'dart', 'svelte', 'vue', 'astro', 'liquid', 'pascal', 'scala', 'lua', 'luau', 'objc', 'r',
  'solidity', 'nix', 'yaml', 'twig', 'xml', 'properties', 'cfml', 'cfscript', 'cfquery', 'cobol', 'vbnet', 'erlang',
  'terraform', 'unknown',
] as const satisfies readonly Language[];

/** Node bool-flag bit pairs: bit(2n) = present, bit(2n+1) = value. */
export const FLAG = {
  isExported: 0,
  isAsync: 1,
  isStatic: 2,
  isAbstract: 3,
} as const;

/** visibility byte values (0 = absent). */
export const VISIBILITIES = [undefined, 'public', 'private', 'protected', 'internal'] as const;

/** provenance byte values (0 = absent). */
export const PROVENANCES = [undefined, 'tree-sitter', 'scip', 'heuristic'] as const;

/**
 * Resolution (codegraph-kernel/src/resolve, src/resolution/kernel-route.ts):
 * the members of `ResolutionContext` in the order the kernel's callbacks
 * number them. Mirror of `resolve::context::MEMBERS`; the loader routes no
 * resolution to a binary whose table differs.
 */
export const RESOLVE_MEMBERS = [
  'getNodesInFile', 'fileHasExportedNode', 'getExportedNodesInFile', 'getNodesInFileNamed', 'getNodesByName',
  'isAbsentName', 'getNodesByQualifiedName', 'getNodesByKind', 'iterateNodesByKind', 'fileExists', 'readFile',
  'noteModuleConfigFile', 'fileContains', 'scanFile', 'getFileLines', 'getMethodMatches', 'getProjectRoot',
  'getAllFiles', 'getNodesByLowerName', 'getNodeNamesOfKinds', 'getNodeNamesOfLanguageKinds', 'rememberNode',
  'getSupertypes', 'getSupertypeNodes', 'getSuperclassNodes', 'getNodeById', 'getImportMappings', 'resolveImport',
  'isOutOfRepoImport', 'resolveModuleFile', 'isDeclaredPackage', 'isIndexedFile', 'getProjectAliases',
  'getNearestAliases', 'getPhpWebRoot', 'getGoPackageDir', 'getWorkspacePackages', 'getReExports', 'listDirectories',
  'getCppIncludeDirs', 'getCargoCrates', 'getCppIncludeNodes',
] as const;

/** The codes past the members in a resolution callback: the first unported function, then the stream steps. */
export const RESOLVE_HELPER_BASE = 64;
export const RESOLVE_ITER_NEXT = 120;
export const RESOLVE_ITER_END = 121;

/**
 * A node list as resolution hands it over (`resolve::node`): a 16-byte header
 * (version, count, handle, arena offset), a 128-byte row per node (the
 * extraction node row's 96 bytes, then filePath, language, updatedAt and a
 * flag byte), then the UTF-8 arena.
 */
export const RNODE_VERSION = 1;
export const RNODE_HEADER = 16;
export const RNODE_ROW = 128;
export const RNODE = {
  filePath: 96, // str
  language: 104, // str
  updatedAt: 112, // f64
  flags: 120, // u8 — RNODE_FLAG bits
} as const;
export const RNODE_FLAG = {
  unreadable: 1,
  decoratorsEmpty: 2,
  typeParametersEmpty: 4,
  noUpdatedAt: 8,
} as const;
/** A ResolvedRef's `resolvedBy`, by the code the outcome record carries. */
export const RESOLVED_BY = [
  'exact-match', 'import', 'qualified-name', 'framework', 'fuzzy', 'instance-method', 'file-path', 'function-ref',
] as const;
