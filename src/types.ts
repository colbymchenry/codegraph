/**
 * CodeGraph Type Definitions
 *
 * Core types for the semantic knowledge graph system.
 */

// =============================================================================
// Union Types
// =============================================================================

/**
 * Types of nodes in the knowledge graph.
 *
 * Defined as a runtime-iterable `as const` array so the same source
 * of truth backs both the TS type and any runtime validation
 * (e.g. the search query parser).
 *
 * The ARRAY ORDER is part of the native kernel's wire contract (kinds cross
 * the boundary as indexes — see src/extraction/kernel/layout.ts); append new
 * kinds, never reorder.
 */
export const NODE_KINDS = [
  'file',
  'module',
  'class',
  'struct',
  'interface',
  'trait',
  'protocol',
  'function',
  'method',
  'property',
  'field',
  'variable',
  'constant',
  'enum',
  'enum_member',
  'type_alias',
  'namespace',
  'parameter',
  'import',
  'export',
  'route',
  'component',
  'union',
] as const;

export type NodeKind = (typeof NODE_KINDS)[number];

/**
 * The docstring both engines give a Java record's implicit component accessor
 * (languages/java.ts, codegraph-kernel/src/java.rs). The resolver reaches one
 * only through what types its receiver, never by a name-only guess.
 */
export const IMPLICIT_RECORD_ACCESSOR_DOC = 'Implicit record component accessor';

/**
 * Types of edges (relationships) between nodes.
 *
 * Runtime-iterable like NODE_KINDS. The ARRAY ORDER is part of the native
 * kernel's wire contract (kinds cross the boundary as indexes — see
 * src/extraction/kernel/layout.ts); append new kinds, never reorder.
 */
export const EDGE_KINDS = [
  'contains',        // Parent contains child (file→class, class→method)
  'calls',           // Function/method calls another
  'imports',         // File imports from another
  'exports',         // File exports a symbol
  'extends',         // Class/interface extends another
  'implements',      // Class implements interface
  'references',      // Generic reference to another symbol
  'type_of',         // Variable/parameter has type
  'returns',         // Function returns type
  'instantiates',    // Creates instance of class
  'overrides',       // Method overrides parent method
  'decorates',       // Decorator applied to symbol
  'navigates',       // Navigates to a screen/route (Expo Router `router.push('/x')`)
] as const;

export type EdgeKind = (typeof EDGE_KINDS)[number];

/**
 * Supported programming languages. See NODE_KINDS for why this is a
 * runtime-iterable const array.
 */
export const LANGUAGES = [
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'arkts',
  'python',
  'go',
  'rust',
  'java',
  'c',
  'cpp',
  'csharp',
  'razor',
  'php',
  'ruby',
  'swift',
  'kotlin',
  'dart',
  'svelte',
  'vue',
  'astro',
  'liquid',
  'pascal',
  'scala',
  'lua',
  'luau',
  'objc',
  'r',
  'solidity',
  'nix',
  'yaml',
  'twig',
  'xml',
  'properties',
  'cfml',
  'cfscript',
  'cfquery',
  'cobol',
  'vbnet',
  'erlang',
  'terraform',
  'unknown',
] as const;

export type Language = (typeof LANGUAGES)[number];

// =============================================================================
// Core Graph Types
// =============================================================================

/**
 * A node in the knowledge graph representing a code symbol
 */
export interface Node {
  /** Unique identifier (hash of file path + qualified name) */
  id: string;

  /** Type of code element */
  kind: NodeKind;

  /** Simple name (e.g., "calculateTotal") */
  name: string;

  /** Fully qualified name (e.g., "src/utils.ts::MathHelper.calculateTotal") */
  qualifiedName: string;

  /** File path relative to project root */
  filePath: string;

  /** Programming language */
  language: Language;

  /** Starting line number (1-indexed) */
  startLine: number;

  /** Ending line number (1-indexed) */
  endLine: number;

  /** Starting column (0-indexed) */
  startColumn: number;

  /** Ending column (0-indexed) */
  endColumn: number;

  /** Documentation string if present */
  docstring?: string;

  /** Function/method signature */
  signature?: string;

  /** Visibility modifier */
  visibility?: 'public' | 'private' | 'protected' | 'internal';

  /** Whether symbol is exported */
  isExported?: boolean;

  /** Whether symbol is async */
  isAsync?: boolean;

  /** Whether symbol is static */
  isStatic?: boolean;

  /** Whether symbol is abstract */
  isAbstract?: boolean;

  /** Decorators/annotations applied */
  decorators?: string[];

  /** Generic type parameters */
  typeParameters?: string[];

  /**
   * Normalized return/result type name for a function/method (the bare class
   * name, smart-pointer pointee unwrapped). Captured for C/C++ so resolution
   * can infer a chained receiver's type from what the inner call returns —
   * `Foo::instance().bar()` resolves `bar` on `Foo` (issue #645). Undefined for
   * languages/symbols where it isn't captured.
   */
  returnType?: string;

  /** When the node was last updated */
  updatedAt: number;

  /**
   * The members of the object literal this declaration is initialized with,
   * by name (#3408): what finds one that has no node of its own. Set by
   * extraction and stored beside the node, in the list a search by name reads
   * (search/object-member-names.ts); a node read from the index never has it.
   */
  objectMembers?: ObjectMemberNames;
}

/**
 * A name for a symbol that outlives its node's id, which holds the symbol's
 * line: what to save to find the symbol again after its file was edited.
 */
export interface SymbolKey {
  /** `<file path>#<kind>:<qualified name>`, and `~2`, `~3`, … after the first of several symbols that share all that. */
  stableKey: string;
  /**
   * The symbol's place, from 1, among those that share its path, kind and
   * name; absent when it is the only one. When present, adding or removing one
   * of them above it moves the key to another symbol: compare `sourceHash`.
   */
  keyOrdinal?: number;
  /** Hash of the symbol's source text: unchanged when the symbol only moved. Absent for a configuration key, whose value may be a secret. */
  sourceHash?: string;
}

/** A declaration's listed members: see search/object-member-names.ts for both strings. */
export interface ObjectMemberNames {
  names: string;
  lines: string;
}

/**
 * An edge representing a relationship between two nodes
 */
export interface Edge {
  /** Source node ID */
  source: string;

  /** Target node ID */
  target: string;

  /** Type of relationship */
  kind: EdgeKind;

  /** Additional context about the relationship */
  metadata?: Record<string, unknown>;

  /** Line number where relationship occurs (e.g., call site) */
  line?: number;

  /** Column number where relationship occurs */
  column?: number;

  /** How this edge was created */
  provenance?: 'tree-sitter' | 'scip' | 'heuristic';
}

/**
 * Metadata about a tracked file
 */
export interface FileRecord {
  /** File path relative to project root */
  path: string;

  /** Content hash for change detection */
  contentHash: string;

  /** Detected language */
  language: Language;

  /** File size in bytes */
  size: number;

  /** Last modification timestamp */
  modifiedAt: number;

  /** When last indexed */
  indexedAt: number;

  /** Number of nodes extracted */
  nodeCount: number;

  /** Any extraction errors */
  errors?: ExtractionError[];

  /**
   * Tool-generated source, decided at index time from the filename
   * convention OR a generation banner in the file's header (see
   * extraction/generated-detection.ts). A relevance hint for ranking, not a
   * hard filter. Absent on indexes built before schema v9 — treat
   * `undefined` as "content signal unknown, fall back to the path check".
   */
  generated?: boolean;
}

/**
 * Files found against files that yielded symbols, by language, for `status`.
 * `GraphStats.filesByLanguage` counts files by what they are, so on its own it
 * reads the same for a language that parsed and one that yielded nothing.
 */
export interface LanguageCoverage {
  /**
   * Files that yielded a symbol, for the languages expected to. A language
   * tracked at file level (yaml, most xml) has no entry: nothing is missing.
   */
  parsedFilesByLanguage: Partial<Record<Language, number>>;
  /** Languages expected to yield symbols that have files, none of which did. */
  unparsedLanguages: Language[];
}

/**
 * Indexed files whose symbols are missing even though their content hash is
 * current — what a hash comparison alone calls "up to date" (#2336). Paths are
 * project-relative and sorted.
 */
export interface IndexHealth {
  /**
   * Files `sync` re-indexes: stored while their grammar could not load (#2335)
   * or stored with no nodes and no recorded reason (#1541).
   */
  needsReindex: string[];
  /**
   * Files with a recorded parse error and no symbols from it. Deterministic:
   * they stay this way until the file (or the parser) changes.
   */
  parseErrors: string[];
  /**
   * Source files over the size limit (`MAX_SOURCE_FILE_SIZE_BYTES`): tracked,
   * never parsed, so the graph holds none of their symbols. Empty on purpose,
   * and nothing to repair, but reported: a search, a caller list or an impact
   * report says nothing of what is in them, and silence reads as "not there".
   */
  oversize: { path: string; size: number }[];
}

// =============================================================================
// Extraction Types
// =============================================================================

/**
 * Result from parsing a source file
 */
export interface ExtractionResult {
  /** Extracted nodes */
  nodes: Node[];

  /** Extracted edges */
  edges: Edge[];

  /** References that couldn't be resolved yet */
  unresolvedReferences: UnresolvedReference[];

  /** Any errors during extraction */
  errors: ExtractionError[];

  /** Extraction duration in milliseconds */
  durationMs: number;

  /**
   * Deferred-decode transport (native kernel, bulk-index path): when present,
   * `nodes`/`edges`/`unresolvedReferences` are EMPTY and the file's tables
   * ride as flat buffers to be decoded at the store boundary (the store
   * worker), so the MAIN thread never materializes per-node objects.
   * `kernelCounts` carries the table sizes for bookkeeping. Decode into a
   * plain result with `materializeKernelResult` (src/extraction/kernel).
   */
  kernelBuffers?: {
    meta: Uint8Array;
    nodes: Uint8Array;
    edges: Uint8Array;
    refs: Uint8Array;
    arena: Uint8Array;
  };
  kernelCounts?: { nodes: number; edges: number; refs: number };
}

/**
 * Error during code extraction
 */
export interface ExtractionError {
  /** Error message */
  message: string;

  /** File path where the error occurred */
  filePath?: string;

  /** Line number if available */
  line?: number;

  /** Column number if available */
  column?: number;

  /** Error severity */
  severity: 'error' | 'warning';

  /** Error code for categorization */
  code?: string;
}

/**
 * Kinds an unresolved reference can carry. `function_ref` is internal-only —
 * a function name used as a VALUE (callback registration, #756). It never
 * becomes an edge kind: resolution maps it to a `references` edge targeting
 * function/method nodes only (see `matchFunctionRef`).
 */
export type ReferenceKind = EdgeKind | 'function_ref';

/**
 * A reference that couldn't be resolved during extraction
 */
export interface UnresolvedReference {
  /** ID of the node containing the reference */
  fromNodeId: string;

  /** Name being referenced */
  referenceName: string;

  /** Type of reference (call, type, import, etc.) */
  referenceKind: ReferenceKind;

  /** Location of the reference */
  line: number;
  column: number;

  /** File path where reference occurs (denormalized for performance) */
  filePath?: string;

  /** Language of the source file (denormalized for performance) */
  language?: Language;

  /** Possible qualified names it might resolve to */
  candidates?: string[];

  /**
   * `unresolved_refs.id` when this ref was loaded from the database. Post-pass
   * cleanup (delete-on-resolve / park-as-failed) targets exactly this row.
   * Without it, cleanup falls back to deleting by (fromNodeId, referenceName,
   * referenceKind) — which also removes SIBLING rows (same caller calling the
   * same callee at other lines) that a later batch hasn't attempted yet, so
   * their edges were silently never created when a batch boundary split the
   * call sites (#1269).
   */
  rowId?: number;
}

// =============================================================================
// Query Types
// =============================================================================

/**
 * A subgraph containing a subset of the knowledge graph
 */
export interface Subgraph {
  /** Nodes in this subgraph */
  nodes: Map<string, Node>;

  /** Edges in this subgraph */
  edges: Edge[];

  /** Root node IDs (entry points) */
  roots: string[];

  /**
   * Retrieval confidence for context-style queries. `'low'` means the query
   * resolved only to isolated common-word matches (no entry point corroborated
   * by 2+ distinct query terms) — callers should surface an honest handoff to
   * explore/trace rather than present the results as comprehensive. Undefined
   * for graph traversals that don't run the search-ranking path.
   */
  confidence?: 'high' | 'low';

  /** True when a traversal stopped at its node/edge safety budget. */
  truncated?: boolean;

  /**
   * The roots that are members the query matched as members (#3408): by name,
   * by two of its words, or as the only thing it matched. A member of an
   * object literal is used by nothing the graph records, so what says it
   * belongs in the answer is this match and not its edges.
   */
  memberRoots?: string[];
}

/** Safety budgets for impact traversal on high-fanout graphs. */
export interface ImpactOptions {
  /** Maximum nodes retained, including the focal node. Default: 10,000. */
  maxNodes?: number;
  /** Maximum edges retained. Default: 50,000. */
  maxEdges?: number;
}

/**
 * Options for graph traversal
 */
export interface TraversalOptions {
  /** Maximum depth to traverse (default: Infinity) */
  maxDepth?: number;

  /** Edge types to follow (default: all) */
  edgeKinds?: EdgeKind[];

  /** Node types to include (default: all) */
  nodeKinds?: NodeKind[];

  /** Direction of traversal */
  direction?: 'outgoing' | 'incoming' | 'both';

  /** Maximum nodes to return */
  limit?: number;

  /** Whether to include the starting node */
  includeStart?: boolean;
}

/**
 * Options for searching the graph
 */
export interface SearchOptions {
  /** Node types to search */
  kinds?: NodeKind[];

  /** Languages to include */
  languages?: Language[];

  /** File path patterns to include */
  includePatterns?: string[];

  /** File path patterns to exclude */
  excludePatterns?: string[];

  /** Maximum results to return */
  limit?: number;

  /**
   * Only what the text index holds for the query: no scan of every name for a
   * substring, and no nearest-name guess, when it holds nothing. For a caller
   * that asks as a last resort and must not pay for a miss: those two read
   * every name in the index, tens of milliseconds a word on a large one.
   */
  indexedTextOnly?: boolean;

  /**
   * Also the members object literals list by name (#3408), each as a `field`
   * node: what a list of matches shows a person or an agent. Such a node is
   * read from its owner's list and no table holds it, so a caller that goes
   * on to ask the graph about its results must not ask for these.
   */
  listedMembers?: boolean;

  /** Offset for pagination */
  offset?: number;

  /** Whether search is case-sensitive */
  caseSensitive?: boolean;
}

/**
 * A search result with relevance scoring
 */
export interface SearchResult {
  /** Matching node */
  node: Node;

  /**
   * Relevance score for relative ranking only — higher is more relevant.
   * NOT normalized and NOT a 0-1 fraction: the FTS path returns an unbounded
   * BM25 magnitude (often in the tens or hundreds), while the fuzzy/exact
   * paths return ~0-1. Use it to order results, not as an absolute percentage.
   */
  score: number;

  /** Matched text snippets for highlighting */
  highlights?: string[];
}

/**
 * A symbol whose name-segments match prose words from a prompt — the
 * graph-derived signal behind the front-load hook's medium tier
 * (CodeGraph.getSegmentMatches). Always verified to exist in `nodes` at the
 * time it is returned.
 */
export interface SegmentMatch {
  /** Symbol name as indexed (e.g. `OrderStateMachine`). */
  name: string;
  /** Kind of the representative definition. */
  kind: NodeKind;
  /** File of the representative definition. */
  filePath: string;
  /** 1-based start line of the representative definition. */
  startLine: number;
  /** The prompt words (normalized) that matched this name's segments. */
  matchedWords: string[];
}

// =============================================================================
// Context Types
// =============================================================================

/**
 * Context information for code understanding
 */
export interface Context {
  /** Primary node being examined */
  focal: Node;

  /** Nodes containing the focal node (file, class, etc.) */
  ancestors: Node[];

  /** Nodes directly contained by focal node */
  children: Node[];

  /** Incoming references (who calls/uses this) */
  incomingRefs: Array<{ node: Node; edge: Edge }>;

  /** Outgoing references (what this calls/uses) */
  outgoingRefs: Array<{ node: Node; edge: Edge }>;

  /** Related type information */
  types: Node[];

  /** Relevant imports */
  imports: Node[];
}

/**
 * A block of code with context
 */
export interface CodeBlock {
  /** The code content */
  content: string;

  /** File path */
  filePath: string;

  /** Starting line */
  startLine: number;

  /** Ending line */
  endLine: number;

  /** Language for syntax highlighting */
  language: Language;

  /** Associated node if extracted */
  node?: Node;
}

// =============================================================================
// Database Types
// =============================================================================

/**
 * Database schema version info
 */
export interface SchemaVersion {
  /** Current schema version */
  version: number;

  /** When schema was created/updated */
  appliedAt: number;

  /** Description of this version */
  description?: string;
}

/**
 * Statistics about the knowledge graph
 */
export interface GraphStats {
  /** Total number of nodes */
  nodeCount: number;

  /** Total number of edges */
  edgeCount: number;

  /** Number of tracked files */
  fileCount: number;

  /** Node counts by kind */
  nodesByKind: Record<NodeKind, number>;

  /** Edge counts by kind */
  edgesByKind: Record<EdgeKind, number>;

  /** File counts by language */
  filesByLanguage: Record<Language, number>;

  /** Database size in bytes */
  dbSizeBytes: number;

  /** Size of the SQLite `-wal` sidecar in bytes (0 when absent). A WAL far
   * larger than the DB at rest means killed sessions left it behind (#1431). */
  walSizeBytes: number;

  /** Last update timestamp */
  lastUpdated: number;
}

// =============================================================================
// Task Context Types (for buildContext)
// =============================================================================

/**
 * Input for building task context
 */
export type TaskInput = string | { title: string; description?: string };

/**
 * Options for building task context
 */
export interface BuildContextOptions {
  /** Maximum number of nodes to include (default: 50) */
  maxNodes?: number;

  /** Maximum number of code blocks to include (default: 10) */
  maxCodeBlocks?: number;

  /** Maximum characters per code block (default: 2000) */
  maxCodeBlockSize?: number;

  /** Whether to include code blocks (default: true) */
  includeCode?: boolean;

  /** Output format (default: 'markdown') */
  format?: 'markdown' | 'json';

  /** Number of semantic search results (default: 5) */
  searchLimit?: number;

  /** Graph traversal depth from entry points (default: 2) */
  traversalDepth?: number;

  /** Minimum semantic similarity score (default: 0.3) */
  minScore?: number;
}

/**
 * Full context for a task, ready for Claude
 */
export interface TaskContext {
  /** The original query/task */
  query: string;

  /** Subgraph of relevant nodes and edges */
  subgraph: Subgraph;

  /** Entry point nodes (from semantic search) */
  entryPoints: Node[];

  /** Code blocks extracted from key nodes */
  codeBlocks: CodeBlock[];

  /** Files involved in this context */
  relatedFiles: string[];

  /** Brief summary of the context */
  summary: string;

  /** Statistics about the context */
  stats: {
    /** Number of nodes included */
    nodeCount: number;
    /** Number of edges included */
    edgeCount: number;
    /** Number of files touched */
    fileCount: number;
    /** Number of code blocks included */
    codeBlockCount: number;
    /** Total characters in code blocks */
    totalCodeSize: number;
  };
}

/**
 * Options for finding relevant context
 */
export interface FindRelevantContextOptions {
  /** Number of semantic search results (default: 5) */
  searchLimit?: number;

  /** Graph traversal depth (default: 2) */
  traversalDepth?: number;

  /** Maximum nodes in result (default: 50) */
  maxNodes?: number;

  /** Minimum semantic similarity score (default: 0.3) */
  minScore?: number;

  /** Edge types to follow in traversal */
  edgeKinds?: EdgeKind[];

  /** Node types to include */
  nodeKinds?: NodeKind[];

  /**
   * Extra symbol names to merge in as exact-name search candidates, at a
   * dampened score. Fed by the segment-vocabulary supplement (CodeGraph.
   * findRelevantContext): word-level query terms can't reach camelCase names
   * through FTS — `pinFeedIfNearBottom` is one FTS token — so names whose
   * SEGMENTS the query's words name are seeded here instead.
   */
  seedNames?: string[];

  /**
   * The query is anchored on names the index defines, so its words are matched
   * as exact names and no other way: no stem or prefix of a name, no text
   * search, no camelCase part of a name. Each of those widens a description
   * into the code it may mean; around an exact name they only add code that
   * shares a word with it (`goValueIsCall` → a C++ `Call`). The graph around
   * the matched definitions is gathered as for any query.
   */
  exactNamesOnly?: boolean;

  /**
   * The names an anchored query (`exactNamesOnly`) resolved to definitions,
   * looked up as exact names beside the ones its words are read as. The
   * patterns that read a query's words do not read every name the graph holds:
   * one with a digit in it (`Thing0`, `sha256Hex`, `parseV2`) is none of
   * camelCase, snake_case or an acronym. The word search used to reach such a
   * name; with it off, only the caller that resolved the name can hand it in.
   */
  exactNames?: string[];
}
