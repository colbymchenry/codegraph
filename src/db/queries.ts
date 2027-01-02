/**
 * Database Queries
 *
 * Prepared statements for CRUD operations on the knowledge graph.
 */

import { SqliteDatabase, SqliteStatement } from './sqlite-adapter';
import {
  Node,
  Edge,
  FileRecord,
  UnresolvedReference,
  NodeKind,
  EdgeKind,
  Language,
  GraphStats,
  SearchOptions,
  SearchResult,
  NODE_KINDS,
} from '../types';
import { safeJsonParse } from '../utils';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { isTestFile, kindBonus, nameMatchBonus, scorePathRelevance } from '../search/query-utils';
import { parseQuery, boundedEditDistance, type ParsedQuery } from '../search/query-parser';
import { isGeneratedFile } from '../extraction/generated-detection';
import { splitIdentifierSegments } from '../search/identifier-segments';
import { isModuleKey, referenceNameTail, MEMBER_TAIL_SQL, MODULE_PARKED_SQL } from './reference-tail';
import { OBJECT_DATA_MEMBER_SQL } from '../resolution/object-members';
import { findListedMembers, findListedMembersHoldingTwo, listedMemberId, memberNameWords, parseListedMemberId, type ListedMember } from '../search/object-member-names';
import { ParameterFlowQueries } from './parameter-flow-queries';
import { NAME_SUBSTRING_KINDS, buildNameSubstringIndex, searchNameSubstring, type NameSubstringIndex, type ScanOrder } from './name-substring-index';

/**
 * Files that should not be candidates for "dominant file" detection: tests,
 * examples and tool-generated files. Generated files (`*.pb.go`, `*.pulsar.go`,
 * mock outputs, …) often have huge in-file edge counts that dwarf the real
 * source — etcd's `rpc.pb.go` has 4× the in-file edges of `server.go`.
 *
 * Path patterns plus, when the caller passes the indexed set, files whose
 * HEADER declares them generated — a `payroll.go` full of generated CRUD has
 * exactly the same edge-density problem as `rpc.pb.go` and nothing in its name
 * to catch it (#1500).
 */
function isLowValueFile(filePath: string, generated?: ReadonlySet<string>): boolean {
  if (generated?.has(filePath)) return true;
  // Tests, examples, fixtures and benchmarks by the engine's own reading —
  // LLVM's `unittests/`, Google's `foo_unittest.cc`, a C++ `FooTest.cpp` —
  // plus the singular `__test__/` some projects use.
  return isTestFile(filePath) || /(?:^|\/)__test__\//i.test(filePath) || isGeneratedFile(filePath);
}

const SQLITE_PARAM_CHUNK_SIZE = 500;

/** The outgoing edges past which a walk reads only those to the kinds it keeps (getOutgoingEdgesToKinds). */
const WIDE_NODE_EDGES = 256;
/** Sorts after every id: the last character there is, twice. */
const LAST_ID = '\u{10FFFF}\u{10FFFF}';

/**
 * How an import names a folder only through where it is written: `.`, or a
 * folder up to twelve levels above (`..`, `../..`, with or without the
 * trailing `/`).
 */
const FOLDER_SPECIFIERS: readonly string[] = (() => {
  const names = ['.', './'];
  for (let levels = 1; levels <= 12; levels++) {
    const up = Array.from({ length: levels }, () => '..').join('/');
    names.push(up, `${up}/`);
  }
  return names;
})();

/** A name a member reference's receiver can be: not a file's name, nor a `module:` key. */
const RECEIVER_NAME = /^[A-Za-z_$][\w$]*$/;

/**
 * A SQL predicate: is the node aliased `alias` a member an INTERFACE declares?
 *
 * `method_signature` / `property_signature` enter the graph as `method` /
 * `property` nodes hung off their interface by a `contains` edge (#1638). They
 * have no body and originate no behaviour, so for a structural judgement about
 * a FILE they are the interface restated, not an extra thing the file declares.
 * See {@link QueryBuilder.getAmbientDeclarationPathsAmong}, the one caller, for
 * why treating them as opaque would break that rule in three places at once.
 *
 * Seeks `idx_edges_target_kind`, so it costs a key lookup per row rather than a
 * join over the whole edge table.
 */
const IS_INTERFACE_MEMBER = (alias: string): string => `EXISTS (
  SELECT 1 FROM edges ce JOIN nodes owner ON owner.id = ce.source
   WHERE ce.target = ${alias}.id AND ce.kind = 'contains' AND owner.kind = 'interface'
)`;

/**
 * A SQL predicate: is the reference name in `column` written through one of
 * the names in the JSON array bound to the next two parameters, as the name
 * itself or as a member read through it (`Order.objects` through `Order`)?
 */
const THROUGH_NAMES = (column: string): string => `(
  ${column} IN (SELECT value FROM json_each(?))
  OR (instr(${column}, '.') > 1 AND substr(${column}, 1, instr(${column}, '.') - 1) IN (SELECT value FROM json_each(?)))
)`;

/**
 * How much of the exact-name bonus a `deprioritize`d path keeps (#982). Damped
 * rather than zeroed: a query that genuinely targets that tree must still rank
 * it, the same "discount, don't erase" rule the path penalty follows.
 *
 * Derived rather than picked. `nameMatchBonus`'s prefix arm tops out below
 * `10 + 30 = 40`, and a de-prioritized node also takes the -15 path penalty, so
 * `80 * SCALE - 15 > 40` is what stops a damped WHOLE-QUERY exact match from
 * losing to a mere prefix match. 0.75 clears it (45). Measured on a 62k-node
 * django index: at 0.25 that invariant breaks in practice — `child`, `parent`
 * and `method` lose rank 1 to `children`, `all_parents` and `method_decorator`
 * — while crowd-out removal is almost flat between 0.75 and 0.5 (39 vs 40 of 88
 * peripheral top-10 slots cleared), so a deeper discount buys little and costs
 * the invariant. Pinned by a test.
 */
export const DEPRIORITIZED_NAME_BONUS_SCALE = 0.75;

/**
 * A `deprioritize` path predicate (#982) that can also hand out a copy with
 * the project's patterns read once, for loops over many paths (#2620).
 */
export interface DeprioritizedPathMatcher {
  (filePath: string): boolean;
  snapshot?: () => (filePath: string) => boolean;
}

/**
 * The fields that tell one node of a file from another across a re-index of
 * that file, whose node ids change with every line shift (#2276).
 */
export type NodeIdentity = Pick<
  Node,
  'id' | 'kind' | 'name' | 'qualifiedName' | 'signature' | 'startLine' | 'startColumn'
>;

/**
 * Database row types (snake_case from SQLite)
 */
interface NodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  language: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  docstring: string | null;
  signature: string | null;
  visibility: string | null;
  is_exported: number;
  is_async: number;
  is_static: number;
  is_abstract: number;
  decorators: string | null;
  type_parameters: string | null;
  return_type: string | null;
  updated_at: number;
}

interface EdgeRow {
  id: number;
  source: string;
  target: string;
  kind: string;
  metadata: string | null;
  line: number | null;
  col: number | null;
  provenance: string | null;
}

interface FileRow {
  path: string;
  content_hash: string;
  language: string;
  size: number;
  modified_at: number;
  indexed_at: number;
  node_count: number;
  errors: string | null;
  /** Absent on pre-v9 rows read through a stale prepared statement. */
  generated?: number | null;
}

interface UnresolvedRefRow {
  id: number;
  from_node_id: string;
  reference_name: string;
  reference_kind: string;
  line: number;
  col: number;
  candidates: string | null;
  file_path: string;
  language: string;
  status: string;
  name_tail: string;
}

/**
 * Convert database row to Node object
 */
/**
 * How much listed-name text may still be read, in characters: what
 * findObjectMembers counts down, across the calls it is handed to. The lists
 * read under it are kept with it, in small letters as the scan wants them, so
 * the second word of a question does not read a long list again.
 */
export interface ObjectMemberScanBudget {
  chars: number;
  /**
   * How many lists may still be read from the database; OBJECT_MEMBER_SCAN_LISTS
   * when not given. A word that is in the names of five thousand small lists
   * costs a read of each, whatever their length.
   */
  rows?: number;
  lists?: Map<number, { lines: string; names: string; lower: string }>;
}

/** The score findObjectMembers gives a member whose whole name the term is; two thirds of it for one that begins with the term, a third for one that holds it. */
const LISTED_MEMBER_WHOLE_NAME_SCORE = 30;

/** A listed member that has no node, as the `field` node a documented member has: what its owner's list says of it (#3408). */
function listedMemberNode(owner: Node, member: ListedMember): Node {
  return {
    id: listedMemberId(owner.id, member),
    kind: 'field',
    name: member.name,
    qualifiedName: [owner.qualifiedName, ...member.path, member.name].join('::'),
    filePath: owner.filePath,
    language: owner.language,
    startLine: member.startLine,
    endLine: member.endLine,
    startColumn: 0,
    endColumn: 0,
    updatedAt: owner.updatedAt,
  };
}

function rowToNode(row: NodeRow): Node {
  return {
    id: row.id,
    kind: row.kind as NodeKind,
    name: row.name,
    qualifiedName: row.qualified_name,
    filePath: row.file_path,
    language: row.language as Language,
    startLine: row.start_line,
    endLine: row.end_line,
    startColumn: row.start_column,
    endColumn: row.end_column,
    docstring: row.docstring ?? undefined,
    signature: row.signature ?? undefined,
    visibility: row.visibility as Node['visibility'],
    isExported: row.is_exported === 1,
    isAsync: row.is_async === 1,
    isStatic: row.is_static === 1,
    isAbstract: row.is_abstract === 1,
    decorators: row.decorators ? safeJsonParse(row.decorators, undefined) : undefined,
    typeParameters: row.type_parameters ? safeJsonParse(row.type_parameters, undefined) : undefined,
    returnType: row.return_type ?? undefined,
    updatedAt: row.updated_at,
  };
}

/**
 * rowToNode for rows that arrive as arrays, whose columns are in `columns` order.
 * Name and id lookups are most of what resolving a reference spends in SQLite,
 * and a row as an array costs about a third less to read than one as an object.
 */
function arrayToNode(columns: string[]): (row: unknown[]) => Node {
  const at = (column: keyof NodeRow): number => columns.indexOf(column);
  const id = at('id');
  const kind = at('kind');
  const name = at('name');
  const qualifiedName = at('qualified_name');
  const filePath = at('file_path');
  const language = at('language');
  const startLine = at('start_line');
  const endLine = at('end_line');
  const startColumn = at('start_column');
  const endColumn = at('end_column');
  const docstring = at('docstring');
  const signature = at('signature');
  const visibility = at('visibility');
  const isExported = at('is_exported');
  const isAsync = at('is_async');
  const isStatic = at('is_static');
  const isAbstract = at('is_abstract');
  const decorators = at('decorators');
  const typeParameters = at('type_parameters');
  const returnType = at('return_type');
  const updatedAt = at('updated_at');
  return (row) => ({
    id: row[id] as string,
    kind: row[kind] as NodeKind,
    name: row[name] as string,
    qualifiedName: row[qualifiedName] as string,
    filePath: row[filePath] as string,
    language: row[language] as Language,
    startLine: row[startLine] as number,
    endLine: row[endLine] as number,
    startColumn: row[startColumn] as number,
    endColumn: row[endColumn] as number,
    docstring: (row[docstring] ?? undefined) as string | undefined,
    signature: (row[signature] ?? undefined) as string | undefined,
    visibility: row[visibility] as Node['visibility'],
    isExported: row[isExported] === 1,
    isAsync: row[isAsync] === 1,
    isStatic: row[isStatic] === 1,
    isAbstract: row[isAbstract] === 1,
    decorators: row[decorators] ? safeJsonParse(row[decorators] as string, undefined) : undefined,
    typeParameters: row[typeParameters] ? safeJsonParse(row[typeParameters] as string, undefined) : undefined,
    returnType: (row[returnType] ?? undefined) as string | undefined,
    updatedAt: row[updatedAt] as number,
  });
}

/** A prepared `SELECT * FROM nodes …`, whose rows come back as nodes. */
interface NodeStatement {
  all(...params: unknown[]): Node[];
  get(...params: unknown[]): Node | undefined;
  iterate(...params: unknown[]): IterableIterator<Node>;
}

function prepareNodeStatement(db: SqliteDatabase, sql: string): NodeStatement {
  const stmt = db.prepare(sql);
  const columns = stmt.rowsAsArrays();
  const toNode = (columns ? arrayToNode(columns) : rowToNode) as (row: unknown) => Node;
  return {
    all: (...params) => (stmt.all(...params) as unknown[]).map(toNode),
    get: (...params) => {
      const row = stmt.get(...params);
      return row === undefined ? undefined : toNode(row);
    },
    *iterate(...params) {
      for (const row of stmt.iterate(...params)) yield toNode(row);
    },
  };
}

/**
 * A search's `path:` and `name:` filters, lowercased once. The values of one
 * family are OR'd and the two families AND'd, and each value is a literal,
 * case-insensitive substring of the file path or the symbol's name, as the
 * query parser documents. JavaScript decides each row a statement returns,
 * since `toLowerCase` folds Unicode, where SQLite's `lower()` and LIKE fold
 * ASCII only, and LIKE would read a `%` or `_` in the value as a wildcard; the
 * statement's own SQL only narrows the rows (see fieldFilterSql).
 */
interface FieldFilters {
  paths: string[];
  names: string[];
}

/** The query's `path:`/`name:` filters, or undefined when it has none. */
function fieldFiltersOf(parsed: ParsedQuery): FieldFilters | undefined {
  if (parsed.pathFilters.length === 0 && parsed.nameFilters.length === 0) return undefined;
  return {
    paths: parsed.pathFilters.map((p) => p.toLowerCase()),
    names: parsed.nameFilters.map((n) => n.toLowerCase()),
  };
}

function passesNameFilters(name: string, filters: FieldFilters): boolean {
  if (filters.names.length === 0) return true;
  const lowered = name.toLowerCase();
  return filters.names.some((n) => lowered.includes(n));
}

function passesFieldFilters(name: string, filePath: string, filters: FieldFilters): boolean {
  if (filters.paths.length > 0) {
    const lowered = filePath.toLowerCase();
    if (!filters.paths.some((p) => lowered.includes(p))) return false;
  }
  return passesNameFilters(name, filters);
}

const PRINTABLE_ASCII = /^[ -~]*$/;

/**
 * WHERE terms (each starting with ` AND `) that keep every `nodes` row the
 * filters could pass, so that SQLite drops most of the others before they
 * reach JavaScript, which still decides (see passesFieldFilters). On text of
 * printable ASCII alone, SQLite's `lower()` and `instr()` agree exactly with
 * `toLowerCase()` and `includes()`, so a printable ASCII value is tested in
 * SQL. Text holding any other character goes on to JavaScript whatever it
 * holds, and that is the only text a value with another character can match.
 */
function fieldFilterSql(filters: FieldFilters, params: (string | number)[]): string {
  let sql = '';
  for (const [column, values] of [['nodes.file_path', filters.paths], ['nodes.name', filters.names]] as const) {
    if (values.length === 0) continue;
    const terms: string[] = [];
    for (const value of values) {
      if (!PRINTABLE_ASCII.test(value)) continue;
      terms.push(`instr(lower(${column}), ?) > 0`);
      params.push(value);
    }
    terms.push(`${column} GLOB '*[^ -~]*'`);
    sql += ` AND (${terms.join(' OR ')})`;
  }
  return sql;
}

/**
 * Convert database row to Edge object
 */
/** A failed python ref through one attribute (`self.c.send`) or a call receiver (`make().send`). */
const FAILED_PY_ATTR_REF = `status = 'failed' AND language = 'python'
  AND reference_name NOT GLOB '*.*.*.*'
  AND (reference_name GLOB '*.*.*' OR reference_name GLOB '*().*')`;

function rowToEdge(row: EdgeRow): Edge {
  return {
    source: row.source,
    target: row.target,
    kind: row.kind as EdgeKind,
    metadata: row.metadata ? safeJsonParse(row.metadata, undefined) : undefined,
    line: row.line ?? undefined,
    column: row.col ?? undefined,
    provenance: row.provenance as Edge['provenance'],
  };
}

/**
 * Convert database row to FileRecord object
 */
function rowToFileRecord(row: FileRow): FileRecord {
  return {
    path: row.path,
    contentHash: row.content_hash,
    language: row.language as Language,
    size: row.size,
    modifiedAt: row.modified_at,
    indexedAt: row.indexed_at,
    nodeCount: row.node_count,
    errors: row.errors ? safeJsonParse(row.errors, undefined) : undefined,
    generated: row.generated === 1,
  };
}

/**
 * Files ranked by edges between two of their own symbols — the input to
 * `getDominantFile`. CROSS JOIN pins the loop order to edges first, then a
 * lookup by id for each end: one pass over the edges whatever the statistics
 * say. With a plain JOIN the planner may start from nodes and, for each node,
 * walk every node in its file and probe edges by (source, target) — quadratic
 * in nodes per file. Sampled stats (`analysis_limit` + `PRAGMA optimize`) can
 * under-count nodes per file and pick that plan, and a few huge files (a
 * generated R.java) then cost ~100 s (#2571). Ties go to the path, so the
 * plan never decides between equal counts.
 *
 * Every file, not a top-N window: the test and generated files the caller
 * drops can fill any window, and then the real dominant file, or its
 * runner-up, was never among the rows (#2578). The window saved nothing
 * either: ORDER BY needs every group, so the aggregate runs to the end
 * whatever the LIMIT; only the rows handed back differ, one per file.
 */
export const DOMINANT_FILE_SQL = `
  SELECT n.file_path AS file_path, COUNT(*) AS edge_count
  FROM edges e
  CROSS JOIN nodes n ON e.source = n.id
  CROSS JOIN nodes m ON e.target = m.id
  WHERE n.file_path = m.file_path
  GROUP BY n.file_path
  ORDER BY edge_count DESC, n.file_path
`;

/**
 * Ranked candidates the low-value filter is asked about at a time, in
 * `computeDominantFile`: the generated flag is a database lookup, so it is
 * made per batch rather than for every file with an in-file edge.
 */
const DOMINANT_FILE_BATCH = 20;

/**
 * Query builder for the knowledge graph database
 */
export class QueryBuilder {
  private db: SqliteDatabase;

  // Project-name tokens (go.mod / package.json / repo dir), normalized. A query
  // word matching one is dropped from path-relevance scoring — it names the
  // whole project, not a symbol, so it carries no discriminative signal (#720).
  // Set once by the CodeGraph instance; empty by default (no down-weighting).
  private projectNameTokens: Set<string> = new Set();
  private isDeprioritizedPath: ((filePath: string) => boolean) | undefined;

  // FTS5 availability flag — detected once at construction time (#1532)
  private _fts5Available: boolean | undefined;

  // Node cache for frequently accessed nodes (LRU-style, max 1000 entries)
  private nodeCache: Map<string, Node> = new Map();
  private readonly maxCacheSize = 1000;

  // getDominantFile()'s answer, tagged with the database change stamp it was
  // computed under (see getChangeStamp). Query-independent, so one value
  // serves every explore until the database changes (#1864).
  private dominantFileMemo:
    | { stamp: string; value: { filePath: string; edgeCount: number; nextEdgeCount: number } | null }
    | undefined;

  // Query-independent reads that a search repeats for every word of its query
  // — the name list the fuzzy fallback scans, the name-substring index — each
  // tagged with the change stamp it was read under, like dominantFileMemo
  // (#2620). See memoizedRead().
  private readMemos = new Map<string, { stamp: string; value: unknown }>();

  // The parameter-flow pass's reads, asked once per method a flow gets to.
  private flowQueries?: ParameterFlowQueries;

  // Prepared statements (lazily initialized)
  private stmts: {
    insertNode?: SqliteStatement;
    updateNode?: SqliteStatement;
    deleteNode?: SqliteStatement;
    deleteNodesByFile?: SqliteStatement;
    findObjectMembers?: SqliteStatement;
    getObjectMemberList?: SqliteStatement;
    getObjectMembersOfOwner?: SqliteStatement;
    getNodeById?: NodeStatement;
    getFieldAt?: NodeStatement;
    getNodesByFile?: NodeStatement;
    getNodesByKind?: NodeStatement;
    insertEdge?: SqliteStatement;
    upsertFile?: SqliteStatement;
    deleteEdgesBySource?: SqliteStatement;
    deleteEdgesByTarget?: SqliteStatement;
    getEdgesBySource?: SqliteStatement;
    hasEdgesPastBound?: SqliteStatement;
    getEdgesByTarget?: SqliteStatement;
    getDependentEdgesByTarget?: SqliteStatement;
    getUnresolvedFromNode?: SqliteStatement;
    getUnresolvedInFile?: SqliteStatement;
    insertFile?: SqliteStatement;
    updateFile?: SqliteStatement;
    deleteFile?: SqliteStatement;
    getFileByPath?: SqliteStatement;
    isIndexedNodeSourceCurrent?: SqliteStatement;
    getAllFiles?: SqliteStatement;
    hasFilesUnder?: SqliteStatement;
    insertUnresolved?: SqliteStatement;
    deleteUnresolvedByNode?: SqliteStatement;
    getUnresolvedByName?: SqliteStatement;
    getNodesByName?: NodeStatement;
    getNodesByNamePrefix?: SqliteStatement;
    fileHasExportedNode?: SqliteStatement;
    existingNodeIdsFull?: SqliteStatement;
    getExportedNodesByFile?: SqliteStatement;
    getNodesByFileAndName?: NodeStatement;
    getNodeIdentitiesByFile?: SqliteStatement;
    getFileNodesByNamePrefix?: SqliteStatement;
    getPhpDocumentRootIncludes?: SqliteStatement;
    getNodesByQualifiedNameExact?: NodeStatement;
    getNodesByLowerName?: NodeStatement;
    hasFilesOfLanguage?: SqliteStatement;
    getCobolIncludesByMember?: SqliteStatement;
    getCobolFilesByStem?: SqliteStatement;
    getUnresolvedCount?: SqliteStatement;
    getUnresolvedBatch?: SqliteStatement;
    getUnresolvedBatchAfter?: SqliteStatement;
    getUnresolvedPrerequisitesAfter?: SqliteStatement;
    getUnresolvedDependentsAfter?: SqliteStatement;
    deleteRefsByRowIdsFull?: SqliteStatement;
    getAllFilePaths?: SqliteStatement;
    getAllNodeNames?: SqliteStatement;
    getCppIncludeNodes?: SqliteStatement;
    getDominantFile?: SqliteStatement;
    getChangeStamp?: SqliteStatement;
    getTopRouteFile?: SqliteStatement;
    unseenName?: SqliteStatement;
    getRoutingManifest?: SqliteStatement;
    getRoutingManifestPerRoute?: SqliteStatement;
    insertNameSegment?: SqliteStatement;
  } = {};

  // Names whose segments were already written this session — skips re-splitting
  // and re-inserting for the same-named nodes that repeat across files ("get",
  // "render", …). Purely a write-path fast path; INSERT OR IGNORE is the
  // correctness backstop. Bounded so a pathological repo can't grow it forever.
  private segmentedNames: Set<string> = new Set();
  private static readonly MAX_SEGMENTED_NAMES = 65536;

  // Multi-row INSERT statements, cached per (statement kind × row count). The
  // bulk write path decomposes N rows into a few fixed batch sizes so each
  // size's statement is prepared once and reused — one .run() binds a whole
  // chunk instead of one row, which is where the per-call overhead lives.
  // Row order within and across chunks is the input order, so rowid assignment
  // (and therefore resolution's insertion-order disambiguation) is identical
  // to the one-row-per-run path.
  private batchStmts: Map<string, SqliteStatement> = new Map();
  // Kind-filtered edge reads build their SQL per call (a variable IN list),
  // but from a handful of kind sets: prepare each shape once. Supertype walks
  // and the member-lookup passes issue them per node, and preparing cost
  // about a third of the read.
  private edgeKindStmts: Map<string, SqliteStatement> = new Map();
  private static readonly BATCH_SIZES: readonly number[] = [128, 32, 8, 1];

  /**
   * Run `rows` through a multi-row `INSERT` built as `head + (tuple,)*n`,
   * decomposed greedily into the cached batch sizes. Preserves row order.
   */
  private runBatched(kind: string, head: string, tuple: string, rows: unknown[][]): void {
    if (rows.length === 0) return;
    let i = 0;
    for (const size of QueryBuilder.BATCH_SIZES) {
      while (rows.length - i >= size) {
        const key = `${kind}:${size}`;
        let stmt = this.batchStmts.get(key);
        if (!stmt) {
          stmt = this.db.prepare(head + new Array(size).fill(tuple).join(','));
          this.batchStmts.set(key, stmt);
        }
        if (size === 1) {
          stmt.run(...rows[i]!);
        } else {
          const params: unknown[] = [];
          for (let r = 0; r < size; r++) {
            const row = rows[i + r]!;
            for (let c = 0; c < row.length; c++) params.push(row[c]);
          }
          stmt.run(...params);
        }
        i += size;
      }
    }
  }

  constructor(db: SqliteDatabase) {
    this.db = db;
    // Detect FTS5 availability once (#1532)
    try {
      db.prepare("SELECT * FROM nodes_fts LIMIT 0").get();
      this._fts5Available = true;
    } catch {
      this._fts5Available = false;
    }
  }

  /**
   * Swap the underlying connection in place. Used by pool workers'
   * connection recycling (plan §7a.6, writes-under-readers): a long-lived
   * read connection pins WAL checkpoint progress, and the deep WAL that
   * accumulates behind it taxes every main-thread B-tree page operation
   * (deletes measured 42.6s → 118.8s from 0 to 4 attached readers on
   * identical hardware). Workers therefore close and reopen their read-only
   * connection at the pool-idle boundary; everything above the connection —
   * this QueryBuilder, the resolver and its warm caches — survives, and only
   * connection-derived state (prepared statements) resets, re-preparing
   * lazily on next use.
   */
  rebind(db: SqliteDatabase): void {
    this.db = db;
    this.stmts = {};
    this.batchStmts.clear();
    this.edgeKindStmts.clear();
    this.flowQueries = undefined;
    // The change stamp is per connection, and fresh connections to two
    // different databases report the same one — the memo goes with the old
    // connection, or a worker following a rebuilt index keeps its answer (#1864).
    this.dominantFileMemo = undefined;
    this.readMemos.clear();
    this.presentSchema.clear();
  }

  /**
   * Tables (`name`) and columns (`table.column`) that later migrations added,
   * found in this connection's database. See {@link hasSchema}.
   */
  private presentSchema = new Set<string>();

  /**
   * Whether the database holds `table`, or its `column`. An index an older
   * release built lacks what later migrations add until a writer's open
   * migrates it, and a read-only open migrates nothing: the CLI's read
   * commands and the prompt hook open read-only so that a running rebuild is
   * left alone (#2913). A read that needs a newer table or column checks for
   * it here and, without it, answers as the migration's defaults would.
   * Found once and remembered, since a schema only grows; a missing one is
   * looked for again, so a writer's later migration is seen.
   */
  private hasSchema(table: string, column?: string): boolean {
    const key = column ? `${table}.${column}` : table;
    if (this.presentSchema.has(key)) return true;
    const found = column
      ? this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) !== undefined
      : this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
    if (found) this.presentSchema.add(key);
    return found;
  }

  /**
   * `compute()`'s answer, reused until the database changes (see
   * getChangeStamp), or null inside a transaction, where a rollback could
   * leave a stale answer under an unchanged stamp: the caller then reads the
   * database directly, as it did before the memo.
   */
  private memoizedRead<T>(key: string, compute: () => T): T | null {
    if (this.db.inTransaction !== false) {
      this.readMemos.delete(key);
      return null;
    }
    const stamp = this.getChangeStamp();
    const memo = this.readMemos.get(key);
    if (memo?.stamp === stamp) return memo.value as T;
    const value = compute();
    this.readMemos.set(key, { stamp, value });
    return value;
  }

  private edgeKindStmt(sql: string): SqliteStatement {
    let stmt = this.edgeKindStmts.get(sql);
    if (!stmt) {
      if (this.edgeKindStmts.size >= 64) this.edgeKindStmts.delete(this.edgeKindStmts.keys().next().value!);
      stmt = this.db.prepare(sql);
      this.edgeKindStmts.set(sql, stmt);
    }
    return stmt;
  }

  /** Set the normalized project-name tokens used to down-weight non-discriminative
   * query words in path scoring (#720). Called once when the project opens. */
  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = tokens;
  }

  /** The normalized project-name tokens (#720); empty if none were derived. */
  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  /**
   * Set the predicate that marks a path as de-prioritized by the project's
   * `codegraph.json` `deprioritize` patterns (#982). Ranking-only: those paths
   * stay indexed and findable, they just stop outranking first-party code.
   * Called once when the project opens; undefined disables the lever.
   */
  setDeprioritizedPathMatcher(matcher: ((filePath: string) => boolean) | undefined): void {
    this.isDeprioritizedPath = matcher;
  }

  /** The `deprioritize` predicate (#982), so other rankers apply the same lever. */
  getDeprioritizedPathMatcher(): ((filePath: string) => boolean) | undefined {
    return this.isDeprioritizedPath;
  }

  /**
   * The `deprioritize` predicate with the project's patterns read once, for a
   * loop that asks about many paths. The plain predicate re-checks
   * `codegraph.json` on every call, which a long query's candidate loops made
   * hundreds of thousands of times (#2620).
   */
  getDeprioritizedPathSnapshot(): ((filePath: string) => boolean) | undefined {
    const matcher = this.isDeprioritizedPath as DeprioritizedPathMatcher | undefined;
    return matcher?.snapshot ? matcher.snapshot() : matcher;
  }

  // ===========================================================================
  // Node Operations
  // ===========================================================================

  /**
   * Insert a new node
   */
  insertNode(node: Node): void {
    if (!this.stmts.insertNode) {
      this.stmts.insertNode = this.db.prepare(`
        INSERT OR REPLACE INTO nodes (
          id, kind, name, qualified_name, file_path, language,
          start_line, end_line, start_column, end_column,
          docstring, signature, visibility,
          is_exported, is_async, is_static, is_abstract,
          decorators, type_parameters, return_type, updated_at
        ) VALUES (
          @id, @kind, @name, @qualifiedName, @filePath, @language,
          @startLine, @endLine, @startColumn, @endColumn,
          @docstring, @signature, @visibility,
          @isExported, @isAsync, @isStatic, @isAbstract,
          @decorators, @typeParameters, @returnType, @updatedAt
        )
      `);
    }

    // Validate required fields to prevent SQLite bind errors
    if (!node.id || !node.kind || !node.name || !node.filePath || !node.language) {
      console.error('[CodeGraph] Skipping node with missing required fields:', {
        id: node.id,
        kind: node.kind,
        name: node.name,
        filePath: node.filePath,
        language: node.language,
      });
      return;
    }

    // INSERT OR REPLACE may overwrite a node we have cached. Drop the
    // stale entry so the next getNodeById sees the new row, not the old
    // one (matches the cache-invalidation pattern used by updateNode and
    // deleteNode below).
    this.nodeCache.delete(node.id);

    this.stmts.insertNode.run({
      id: node.id,
      kind: node.kind,
      name: node.name,
      qualifiedName: node.qualifiedName ?? node.name,
      filePath: node.filePath,
      language: node.language,
      startLine: node.startLine ?? 0,
      endLine: node.endLine ?? 0,
      startColumn: node.startColumn ?? 0,
      endColumn: node.endColumn ?? 0,
      docstring: node.docstring ?? null,
      signature: node.signature ?? null,
      visibility: node.visibility ?? null,
      isExported: node.isExported ? 1 : 0,
      isAsync: node.isAsync ? 1 : 0,
      isStatic: node.isStatic ? 1 : 0,
      isAbstract: node.isAbstract ? 1 : 0,
      decorators: node.decorators ? JSON.stringify(node.decorators) : null,
      typeParameters: node.typeParameters ? JSON.stringify(node.typeParameters) : null,
      returnType: node.returnType ?? null,
      updatedAt: node.updatedAt ?? Date.now(),
    });

    // Segment vocabulary rides the same write path (and transaction) so it can
    // never drift ahead of the nodes it describes. Deletes intentionally leave
    // orphans behind — vocab rows are proposals re-verified against nodes
    // before use, and a full index clears the table at its start. File nodes
    // are excluded: a file's basename duplicates the symbols inside it
    // (state-machine.ts / OrderStateMachine), which double-counts every
    // concept and defeats the singleton-vs-cluster rarity statistics. Import
    // nodes are excluded too (#1144): they're named after module specifiers
    // ("external-unindexed-pkg", "./utils/helpers"), not symbols — an
    // import-only name can never be surfaced (getSegmentMatches requires a
    // real definition), so its rows would only inflate the rarity statistics.
    if (this.isSegmentableKind(node.kind)) this.insertNameSegments(node.name);
    if (node.objectMembers) {
      this.runBatched('insertObjectMembers', QueryBuilder.INSERT_OBJECT_MEMBERS, '(?,?,?)', [
        [node.id, node.objectMembers.lines, node.objectMembers.names],
      ]);
    }
  }

  /**
   * A declaration's listed members go in beside its node (#3408). The node was
   * written just before, by INSERT OR REPLACE: a row the node had is gone with
   * the node it replaced (the foreign key's cascade, which also clears the
   * text index), so this is always an insert.
   */
  private static readonly INSERT_OBJECT_MEMBERS = 'INSERT INTO object_members (owner, lines, names) VALUES ';

  /** Which node kinds contribute their name to the segment vocabulary — the
   *  single gate shared by insertNode, updateNode, the rebuild page query
   *  (getDistinctNodeNames) and the prune (pruneNameSegmentVocab), so the
   *  write paths can't drift apart. */
  private isSegmentableKind(kind: string): boolean {
    return kind !== 'file' && kind !== 'import';
  }

  /** Write `name`'s segments into name_segment_vocab (idempotent). */
  private insertNameSegments(name: string): void {
    const rows: unknown[][] = [];
    this.collectNameSegmentRows(name, rows);
    this.runBatched(
      'insertNameSegments',
      'INSERT OR IGNORE INTO name_segment_vocab (segment, name) VALUES ',
      '(?,?)',
      rows
    );
  }

  /**
   * Insert multiple nodes in a transaction
   */
  insertNodes(nodes: Node[]): void {
    this.db.transaction(() => {
      // Bulk path: same semantics as insertNode() per row (validation, cache
      // invalidation, segment vocab), but bound as multi-row INSERTs — the
      // per-.run() call overhead dominates the store phase on full indexes.
      const rows: unknown[][] = [];
      const segmentRows: unknown[][] = [];
      const memberRows: unknown[][] = [];
      for (const node of nodes) {
        if (!node.id || !node.kind || !node.name || !node.filePath || !node.language) {
          console.error('[CodeGraph] Skipping node with missing required fields:', {
            id: node.id,
            kind: node.kind,
            name: node.name,
            filePath: node.filePath,
            language: node.language,
          });
          continue;
        }
        this.nodeCache.delete(node.id);
        rows.push([
          node.id,
          node.kind,
          node.name,
          node.qualifiedName ?? node.name,
          node.filePath,
          node.language,
          node.startLine ?? 0,
          node.endLine ?? 0,
          node.startColumn ?? 0,
          node.endColumn ?? 0,
          node.docstring ?? null,
          node.signature ?? null,
          node.visibility ?? null,
          node.isExported ? 1 : 0,
          node.isAsync ? 1 : 0,
          node.isStatic ? 1 : 0,
          node.isAbstract ? 1 : 0,
          node.decorators ? JSON.stringify(node.decorators) : null,
          node.typeParameters ? JSON.stringify(node.typeParameters) : null,
          node.returnType ?? null,
          node.updatedAt ?? Date.now(),
        ]);
        if (this.isSegmentableKind(node.kind)) this.collectNameSegmentRows(node.name, segmentRows);
        if (node.objectMembers) memberRows.push([node.id, node.objectMembers.lines, node.objectMembers.names]);
      }
      this.runBatched(
        'insertNodes',
        `INSERT OR REPLACE INTO nodes (
          id, kind, name, qualified_name, file_path, language,
          start_line, end_line, start_column, end_column,
          docstring, signature, visibility,
          is_exported, is_async, is_static, is_abstract,
          decorators, type_parameters, return_type, updated_at
        ) VALUES `,
        '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        rows
      );
      this.runBatched(
        'insertNameSegments',
        'INSERT OR IGNORE INTO name_segment_vocab (segment, name) VALUES ',
        '(?,?)',
        segmentRows
      );
      this.runBatched('insertObjectMembers', QueryBuilder.INSERT_OBJECT_MEMBERS, '(?,?,?)', memberRows);
    })();
  }

  /**
   * Run `fn` as one transaction. The write helpers called inside join it
   * rather than committing on their own, so a crash part-way leaves none of
   * `fn`'s writes behind.
   */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Store one file's whole extraction bundle — nodes, edges, unresolved refs,
   * and the file record — in a SINGLE transaction. The bulk-index path calls
   * this once per file instead of opening one transaction per table (#1015
   * file-order commit discipline is unchanged: callers still invoke it in file
   * order, and row order within is input order).
   *
   * Edges MUST already be endpoint-filtered by the caller (the store path
   * filters to the file's own inserted node ids), so the per-file existence
   * SELECT that insertEdges() pays is skipped here.
   */
  storeFileBundle(bundle: {
    nodes: Node[];
    edges: Edge[];
    refs: UnresolvedReference[];
    file: FileRecord;
  }): void {
    this.db.transaction(() => {
      this.insertNodes(bundle.nodes);
      if (bundle.edges.length > 0) {
        const rows: unknown[][] = [];
        for (const edge of bundle.edges) {
          rows.push([
            edge.source,
            edge.target,
            edge.kind,
            edge.metadata ? JSON.stringify(edge.metadata) : null,
            edge.line ?? null,
            edge.column ?? null,
            edge.provenance ?? null,
          ]);
        }
        this.runBatched(
          'insertEdges',
          'INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance) VALUES ',
          '(?,?,?,?,?,?,?)',
          rows
        );
      }
      if (bundle.refs.length > 0) this.insertUnresolvedRefsBatch(bundle.refs);
      this.upsertFile(bundle.file);
    })();
  }

  /**
   * Collect (segment, name) rows for a name, honouring the same session-dedupe
   * semantics as insertNameSegments(). Shared by the bulk write paths.
   */
  private collectNameSegmentRows(name: string, out: unknown[][]): void {
    if (this.segmentedNames.has(name)) return;
    if (this.segmentedNames.size >= QueryBuilder.MAX_SEGMENTED_NAMES) this.segmentedNames.clear();
    this.segmentedNames.add(name);
    for (const segment of splitIdentifierSegments(name)) out.push([segment, name]);
  }

  /**
   * Update an existing node
   */
  updateNode(node: Node): void {
    if (!this.stmts.updateNode) {
      this.stmts.updateNode = this.db.prepare(`
        UPDATE nodes SET
          kind = @kind,
          name = @name,
          qualified_name = @qualifiedName,
          file_path = @filePath,
          language = @language,
          start_line = @startLine,
          end_line = @endLine,
          start_column = @startColumn,
          end_column = @endColumn,
          docstring = @docstring,
          signature = @signature,
          visibility = @visibility,
          is_exported = @isExported,
          is_async = @isAsync,
          is_static = @isStatic,
          is_abstract = @isAbstract,
          decorators = @decorators,
          type_parameters = @typeParameters,
          return_type = @returnType,
          updated_at = @updatedAt
        WHERE id = @id
      `);
    }

    // Invalidate cache before update
    this.nodeCache.delete(node.id);

    // Validate required fields
    if (!node.id || !node.kind || !node.name || !node.filePath || !node.language) {
      console.error('[CodeGraph] Skipping node update with missing required fields:', node.id);
      return;
    }

    this.stmts.updateNode.run({
      id: node.id,
      kind: node.kind,
      name: node.name,
      qualifiedName: node.qualifiedName ?? node.name,
      filePath: node.filePath,
      language: node.language,
      startLine: node.startLine ?? 0,
      endLine: node.endLine ?? 0,
      startColumn: node.startColumn ?? 0,
      endColumn: node.endColumn ?? 0,
      docstring: node.docstring ?? null,
      signature: node.signature ?? null,
      visibility: node.visibility ?? null,
      isExported: node.isExported ? 1 : 0,
      isAsync: node.isAsync ? 1 : 0,
      isStatic: node.isStatic ? 1 : 0,
      isAbstract: node.isAbstract ? 1 : 0,
      decorators: node.decorators ? JSON.stringify(node.decorators) : null,
      typeParameters: node.typeParameters ? JSON.stringify(node.typeParameters) : null,
      returnType: node.returnType ?? null,
      updatedAt: node.updatedAt ?? Date.now(),
    });

    // updateNode is a second real write path to `nodes` — framework
    // post-extract passes rewrite names through it (NestJS route prefixing),
    // and a renamed node's new name must reach the segment vocabulary just
    // like an inserted one's (#1141). Without this the rename left the new
    // name permanently unsearchable: the old name's rows became honest-gate
    // orphans and the only backfill is gated on the vocab being EMPTY.
    // insertNameSegments is idempotent (in-memory set + INSERT OR IGNORE),
    // so no name-changed check is needed.
    if (this.isSegmentableKind(node.kind)) this.insertNameSegments(node.name);
  }

  /**
   * Delete a node by ID
   */
  deleteNode(id: string): void {
    if (!this.stmts.deleteNode) {
      this.stmts.deleteNode = this.db.prepare('DELETE FROM nodes WHERE id = ?');
    }
    // Invalidate cache
    this.nodeCache.delete(id);
    this.stmts.deleteNode.run(id);
  }

  /**
   * Delete all nodes for a file
   */
  deleteNodesByFile(filePath: string): void {
    if (!this.stmts.deleteNodesByFile) {
      this.stmts.deleteNodesByFile = this.db.prepare('DELETE FROM nodes WHERE file_path = ?');
    }
    // Invalidate cache for nodes in this file
    for (const [id, node] of this.nodeCache) {
      if (node.filePath === filePath) {
        this.nodeCache.delete(id);
      }
    }
    this.stmts.deleteNodesByFile.run(filePath);
  }

  // ===========================================================================
  // Name-segment vocabulary (prompt-hook graph-derived gate)
  // ===========================================================================

  /** Wipe the segment vocabulary. A full index of a fresh database calls this
   *  at its start; the node write path repopulates it as files index, so the
   *  end state is exactly the current names with no orphan rows. */
  clearNameSegmentVocab(): void {
    this.db.exec('DELETE FROM name_segment_vocab');
    this.segmentedNames.clear();
  }

  /**
   * Drop the rows of names that no symbol carries any more, deleted or renamed
   * since they were written. A full index over an existing graph calls this
   * once it has stored everything, instead of clearing the table up front: it
   * never rewrites the names of its unchanged files, so a clear lost those
   * until a rebuild (#2252). The session's dedupe set goes too, so a dropped
   * name that comes back later is written again rather than skipped as
   * already seen.
   */
  pruneNameSegmentVocab(): void {
    this.db.exec(
      "DELETE FROM name_segment_vocab WHERE name NOT IN (SELECT name FROM nodes WHERE kind NOT IN ('file', 'import'))"
    );
    this.segmentedNames.clear();
  }

  /** True when the vocab has no rows — an index built before the table existed.
   *  `sync` uses this to heal such databases (see rebuildNameSegmentVocabFrom). */
  isNameSegmentVocabEmpty(): boolean {
    // Before schema v7 there is no table, which its migration creates empty (#2913).
    if (!this.hasSchema('name_segment_vocab')) return true;
    const row = this.db.prepare('SELECT 1 FROM name_segment_vocab LIMIT 1').get();
    return row === undefined;
  }

  /** One page of distinct segmentable node names, for batched vocab rebuilds
   *  (file basenames and import specifiers are excluded from the vocab — see
   *  insertNode). */
  getDistinctNodeNames(limit: number, offset: number): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT name FROM nodes WHERE kind NOT IN ('file', 'import') ORDER BY name LIMIT ? OFFSET ?")
      .all(limit, offset) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /** Insert segments for a batch of names in one transaction (vocab heal path). */
  insertNameSegmentsBatch(names: string[]): void {
    this.db.transaction(() => {
      const rows: unknown[][] = [];
      for (const name of names) this.collectNameSegmentRows(name, rows);
      this.runBatched(
        'insertNameSegments',
        'INSERT OR IGNORE INTO name_segment_vocab (segment, name) VALUES ',
        '(?,?)',
        rows
      );
    })();
  }

  /**
   * Names whose segments cover at least `minWords` distinct PROMPT WORDS —
   * the co-occurrence probe behind the prompt hook's medium tier: the words
   * "state" and "machine" both being segments of `OrderStateMachine` is strong
   * evidence the prompt names that symbol in prose. Ordered by coverage.
   *
   * Takes (segment variant → original word) pairs and folds variants back to
   * their word INSIDE the SQL: a name matching both `service` and `services`
   * counts ONE word, not two. Counting raw variants let plural-variant pairs
   * of a single word tie with genuine two-word matches and — because ORDER
   * BY/LIMIT run here, before any JS-side re-check — crowd a real match past
   * the LIMIT on vocab-heavy repos (#1146).
   */
  getSegmentCoOccurrence(
    variants: Array<{ segment: string; word: string }>,
    minWords: number,
    limit: number,
  ): Array<{ name: string; matches: number }> {
    if (variants.length === 0 || !this.hasSchema('name_segment_vocab')) return [];
    const placeholders = variants.map(() => '?').join(', ');
    const whens = variants.map(() => 'WHEN ? THEN ?').join(' ');
    const rows = this.db
      .prepare(
        `SELECT name, COUNT(DISTINCT CASE segment ${whens} END) AS matches
         FROM name_segment_vocab
         WHERE segment IN (${placeholders})
         GROUP BY name
         HAVING matches >= ?
         ORDER BY matches DESC, length(name) ASC
         LIMIT ?`,
      )
      .all(
        ...variants.flatMap((v) => [v.segment, v.word]),
        ...variants.map((v) => v.segment),
        minWords,
        limit,
      ) as Array<{ name: string; matches: number }>;
    return rows;
  }

  /** How many distinct names each segment appears in — the rarity signal that
   *  separates a discriminative word ("checkout") from a ubiquitous one ("state"). */
  getSegmentNameCounts(segments: string[]): Map<string, number> {
    if (segments.length === 0 || !this.hasSchema('name_segment_vocab')) return new Map();
    const placeholders = segments.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT segment, COUNT(*) AS n FROM name_segment_vocab
         WHERE segment IN (${placeholders}) GROUP BY segment`,
      )
      .all(...segments) as Array<{ segment: string; n: number }>;
    return new Map(rows.map((r) => [r.segment, r.n]));
  }

  /** Names containing the given segment (rare-single-word tier). */
  getNamesForSegment(segment: string, limit: number): string[] {
    if (!this.hasSchema('name_segment_vocab')) return [];
    const rows = this.db
      .prepare('SELECT name FROM name_segment_vocab WHERE segment = ? ORDER BY length(name) ASC LIMIT ?')
      .all(segment, limit) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /**
   * Get a node by ID
   */
  getNodeById(id: string): Node | null {
    // Check cache first
    if (this.nodeCache.has(id)) {
      const cached = this.nodeCache.get(id)!;
      // Move to end to implement LRU (delete and re-add)
      this.nodeCache.delete(id);
      this.nodeCache.set(id, cached);
      return cached;
    }

    if (!this.stmts.getNodeById) {
      this.stmts.getNodeById = prepareNodeStatement(this.db, 'SELECT * FROM nodes WHERE id = ?');
    }
    const node = this.stmts.getNodeById.get(id);
    if (!node) {
      // No row: the id of a member an object literal lists by name (#3408) is
      // read back from the list, so what a search handed out can be asked for.
      return this.getListedMemberById(id);
    }

    this.cacheNode(node);
    return node;
  }

  /**
   * The listed member `id` names, as findObjectMembers gave it: found again in
   * its owner's list, by its name, its path and its line. Null for any other
   * id, and for a member the list no longer holds there.
   */
  private getListedMemberById(id: string): Node | null {
    const listed = parseListedMemberId(id);
    if (!listed || !this.hasSchema('object_members')) return null;
    const owner = this.getNodeById(listed.owner);
    if (!owner) return null;
    this.stmts.getObjectMembersOfOwner ??= this.db.prepare('SELECT lines, names FROM object_members WHERE owner = ?');
    const row = this.stmts.getObjectMembersOfOwner.get(listed.owner) as { lines: string; names: string } | undefined;
    if (!row) return null;
    const name = listed.path[listed.path.length - 1]!;
    const holders = listed.path.slice(0, -1).join('.');
    // Every member of that name in the list: the one on that line, under those names.
    for (const member of findListedMembers(row.names, row.lines, memberNameWords(name), Number.MAX_SAFE_INTEGER)) {
      if (member.match === 3 && member.name === name && member.startLine === listed.line && member.path.join('.') === holders) {
        return this.memberNode(owner, member);
      }
    }
    return null;
  }

  /**
   * Batch lookup: fetch many nodes by ID in a single SQL round-trip.
   *
   * Replaces the N+1 pattern in graph traversal where every edge would
   * trigger its own `getNodeById` call. For a function with 50 callers
   * this collapses 50 point reads into one IN-list query (~10-50x
   * faster end-to-end).
   *
   * Returns a Map keyed by id so callers can preserve their own ordering
   * (typically the order edges were returned from the graph). Missing IDs
   * are simply absent from the map.
   *
   * Cache-aware: ids already in the LRU cache are served from memory and
   * the SQL query only touches the misses.
   *
   * With `kinds`, only the nodes of those kinds: the rest are left in the
   * database, never read into a row or a node. For a caller that would drop
   * them anyway, as a walk over a declaration's members does with those of a
   * kind it was not asked for.
   */
  getNodesByIds(ids: readonly string[], kinds?: readonly NodeKind[]): Map<string, Node> {
    const out = new Map<string, Node>();
    if (ids.length === 0) return out;
    const only = kinds && kinds.length > 0 ? kinds : undefined;

    // Serve cache hits first; build the miss list for SQL.
    const misses: string[] = [];
    for (const id of ids) {
      const cached = this.nodeCache.get(id);
      if (cached !== undefined) {
        // LRU touch
        this.nodeCache.delete(id);
        this.nodeCache.set(id, cached);
        if (!only || only.includes(cached.kind)) out.set(id, cached);
      } else {
        misses.push(id);
      }
    }
    if (misses.length === 0) return out;

    // Chunk under SQLite's parameter limit (default 999, raised to 32766
    // in better-sqlite3 builds — chunk at 500 for safety across both
    // backends and to keep the query plan simple).
    for (let i = 0; i < misses.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = misses.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = (only
        ? this.db
          .prepare(`SELECT * FROM nodes WHERE id IN (${placeholders}) AND kind IN (${only.map(() => '?').join(',')})`)
          .all(...chunk, ...only)
        : this.db
          .prepare(`SELECT * FROM nodes WHERE id IN (${placeholders})`)
          .all(...chunk)) as NodeRow[];
      for (const row of rows) {
        const node = rowToNode(row);
        out.set(node.id, node);
        this.cacheNode(node);
      }
    }
    return out;
  }

  private getExistingNodeIds(ids: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (ids.length === 0) return out;

    const uniqueIds = [...new Set(ids)];
    for (let i = 0; i < uniqueIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      // Every edge insert checks its endpoints here, a chunk at a time: the
      // full-size statement is prepared once, the final partial chunk ad hoc.
      let stmt: SqliteStatement;
      if (chunk.length === SQLITE_PARAM_CHUNK_SIZE) {
        stmt = this.stmts.existingNodeIdsFull ??= this.db.prepare(
          `SELECT id FROM nodes WHERE id IN (${new Array(SQLITE_PARAM_CHUNK_SIZE).fill('?').join(',')})`
        );
      } else {
        stmt = this.db.prepare(`SELECT id FROM nodes WHERE id IN (${chunk.map(() => '?').join(',')})`);
      }
      const rows = stmt.all(...chunk) as { id: string }[];
      for (const row of rows) {
        out.add(row.id);
      }
    }

    return out;
  }

  /**
   * Add a node to the cache, evicting oldest if needed
   */
  private cacheNode(node: Node): void {
    if (this.nodeCache.size >= this.maxCacheSize) {
      // Evict oldest (first) entry
      const firstKey = this.nodeCache.keys().next().value;
      if (firstKey) {
        this.nodeCache.delete(firstKey);
      }
    }
    this.nodeCache.set(node.id, node);
  }

  /**
   * Clear the node cache
   */
  clearCache(): void {
    this.nodeCache.clear();
  }

  /**
   * Whether any node in `filePath` is exported — `getNodesByFile(f).some((n) =>
   * n.isExported)` as one indexed probe, without decoding the file's nodes.
   */
  fileHasExportedNode(filePath: string): boolean {
    if (!this.stmts.fileHasExportedNode) {
      this.stmts.fileHasExportedNode = this.db.prepare(
        'SELECT 1 FROM nodes WHERE file_path = ? AND is_exported = 1 LIMIT 1'
      );
    }
    return this.stmts.fileHasExportedNode.get(filePath) !== undefined;
  }

  /** The exported nodes of a file, in {@link getNodesByFile} order, decoding only those rows. */
  getExportedNodesByFile(filePath: string): Node[] {
    if (!this.stmts.getExportedNodesByFile) {
      this.stmts.getExportedNodesByFile = this.db.prepare(
        'SELECT * FROM nodes WHERE file_path = ? AND is_exported = 1 ORDER BY start_line, id'
      );
    }
    return (this.stmts.getExportedNodesByFile.all(filePath) as NodeRow[]).map(rowToNode);
  }

  /** The nodes of a file with one name, in {@link getNodesByFile} order, decoding only those rows. */
  getNodesByFileAndName(filePath: string, name: string): Node[] {
    if (!this.stmts.getNodesByFileAndName) {
      this.stmts.getNodesByFileAndName = prepareNodeStatement(
        this.db,
        'SELECT * FROM nodes WHERE file_path = ? AND name = ? ORDER BY start_line, id'
      );
    }
    return this.stmts.getNodesByFileAndName.all(filePath, name);
  }

  /**
   * Get all nodes in a file
   */
  getNodesByFile(filePath: string): Node[] {
    if (!this.stmts.getNodesByFile) {
      this.stmts.getNodesByFile = prepareNodeStatement(
        this.db,
        'SELECT * FROM nodes WHERE file_path = ? ORDER BY start_line, id'
      );
    }
    return this.stmts.getNodesByFile.all(filePath);
  }

  /**
   * The {@link NodeIdentity} of every node in a file, without decoding whole
   * nodes. Read before a re-index deletes the file, so each incoming
   * cross-file edge can follow its target to the node that replaces it (#2276).
   */
  getNodeIdentitiesByFile(filePath: string): NodeIdentity[] {
    if (!this.stmts.getNodeIdentitiesByFile) {
      this.stmts.getNodeIdentitiesByFile = this.db.prepare(
        'SELECT id, kind, name, qualified_name, signature, start_line, start_column FROM nodes WHERE file_path = ?'
      );
    }
    const rows = this.stmts.getNodeIdentitiesByFile.all(filePath) as Array<
      Pick<NodeRow, 'id' | 'kind' | 'name' | 'qualified_name' | 'signature' | 'start_line' | 'start_column'>
    >;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind as NodeKind,
      name: row.name,
      qualifiedName: row.qualified_name,
      signature: row.signature ?? undefined,
      startLine: row.start_line,
      startColumn: row.start_column,
    }));
  }

  /**
   * Get all nodes in several files at once — one chunked `IN` query rather than
   * one {@link getNodesByFile} per file (#1975).
   */
  getNodesByFiles(filePaths: readonly string[]): Node[] {
    const unique = [...new Set(filePaths)];
    const out: Node[] = [];
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT * FROM nodes WHERE file_path IN (${placeholders})`)
        .all(...chunk) as NodeRow[];
      for (const row of rows) out.push(rowToNode(row));
    }
    return out;
  }

  /**
   * Find the file that holds the densest concentration of the project's
   * internal call graph — the "core" file. Used by context-builder to
   * boost ranking of symbols in that file's directory (so e.g. sinatra
   * queries surface `lib/sinatra/base.rb`'s `route!` instead of
   * `sinatra-contrib/lib/sinatra/multi_route.rb`'s `route` extension).
   *
   * Returns null if no file has a meaningful concentration (e.g. spread
   * evenly across many files, or empty index).
   *
   * "Internal" = source and target are in the same file. Cross-file
   * edges aren't useful here — they don't tell us which file is the
   * functional center.
   *
   * Excludes test/spec files from candidacy via path-pattern. The agent's
   * typical question is "how does X work", not "how is X tested", so
   * boosting a test file's directory would be a misfire.
   *
   * The answer depends only on the graph, never on the query, and the
   * aggregation behind it scans every edge — seconds on a large index, paid
   * by every generic explore (#1864). So it is memoized per database change
   * stamp: recomputed only after something wrote to the database.
   */
  getDominantFile(): { filePath: string; edgeCount: number; nextEdgeCount: number } | null {
    // total_changes() counts writes that are later rolled back, so a result
    // read inside a transaction could outlive a ROLLBACK under an unchanged
    // stamp. Never keep one; `undefined` (a runtime without the getter) is
    // treated the same way.
    if (this.db.inTransaction !== false) {
      this.dominantFileMemo = undefined;
      return this.computeDominantFile();
    }
    const stamp = this.getChangeStamp();
    if (this.dominantFileMemo?.stamp === stamp) return this.dominantFileMemo.value;
    const value = this.computeDominantFile();
    this.dominantFileMemo = { stamp, value };
    return value;
  }

  /**
   * A value that differs whenever the database content may have changed
   * since the last call, whoever changed it: `total_changes()` counts the
   * rows this connection inserted, updated or deleted, and
   * `PRAGMA data_version` moves when any OTHER connection — another process's
   * sync, a CLI `codegraph index` beside a running MCP server — commits. Both
   * are O(1), so no write path has to remember to invalidate anything.
   * Coarse on purpose: any write, not just one to nodes/edges, forces a
   * recompute, which only costs time, never a stale answer.
   */
  private getChangeStamp(): string {
    if (!this.stmts.getChangeStamp) {
      this.stmts.getChangeStamp = this.db.prepare(
        'SELECT total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS version'
      );
    }
    const row = this.stmts.getChangeStamp.get() as { changes: number; version: number };
    return `${row.changes}:${row.version}`;
  }

  private computeDominantFile(): { filePath: string; edgeCount: number; nextEdgeCount: number } | null {
    if (!this.stmts.getDominantFile) {
      // Every file ranked; test/generated files are then filtered out in
      // code (regex-grade matching that SQL LIKE can't express). The
      // generated-file filter is critical — without it, etcd's
      // `api/etcdserverpb/rpc.pb.go` (1916 in-file edges, generated
      // protobuf stub) outranks the real `server/etcdserver/server.go`
      // (470 edges) by 4×, and the boost would push the agent toward
      // generated code.
      // Edges-first and tie-broken by path on purpose: see DOMINANT_FILE_SQL (#2571).
      this.stmts.getDominantFile = this.db.prepare(DOMINANT_FILE_SQL);
    }
    const rows = this.stmts.getDominantFile.all() as Array<{ file_path: string; edge_count: number }>;
    // The first two files the filter keeps, in rank order: the dominant file
    // and its runner-up. Filtering a 20-row window instead returned null once
    // 20 test files outranked the real code, and an understated runner-up
    // (0) once 19 did, which passes the caller's "3x the next file" test for
    // a file that is not dominant at all (#2578).
    const kept: Array<{ file_path: string; edge_count: number }> = [];
    for (let i = 0; i < rows.length && kept.length < 2; i += DOMINANT_FILE_BATCH) {
      const batch = rows.slice(i, i + DOMINANT_FILE_BATCH);
      const generated = this.getGeneratedPathsAmong(batch.map(r => r.file_path));
      for (const r of batch) {
        if (isLowValueFile(r.file_path, generated)) continue;
        kept.push(r);
        if (kept.length === 2) break;
      }
    }
    if (kept.length === 0 || kept[0]!.edge_count < 20) return null;
    return {
      filePath: kept[0]!.file_path,
      edgeCount: kept[0]!.edge_count,
      nextEdgeCount: kept[1]?.edge_count ?? 0,
    };
  }

  /**
   * Find the file that holds the densest concentration of the project's
   * `route` nodes (framework-emitted: Express/Gin/Flask/Rails/Drupal/etc.).
   * Used by handleContext on small repos to inline the project's routing
   * config when the agent's query is about request flow — eliminating the
   * "Glob + Read routes.rb" pattern that beats codegraph on tiny realworld
   * template repos.
   *
   * Excludes test/generated files from candidacy. Returns null if there
   * are fewer than 3 non-test routes total, or if no file holds at least
   * 30% of them (diffuse routing → no single answer file).
   *
   * Every route file is counted. A 20-row window, filtered afterwards,
   * returned null once 20 test files held more routes than the app's own,
   * and measured the 30% share against the routes of those 20 files rather
   * than of the project (#2578). One row per file that has a route, so the
   * window saved next to nothing.
   */
  getTopRouteFile(): { filePath: string; routeCount: number; totalRoutes: number } | null {
    if (!this.stmts.getTopRouteFile) {
      this.stmts.getTopRouteFile = this.db.prepare(`
        SELECT file_path, COUNT(*) AS cnt
        FROM nodes
        WHERE kind = 'route'
        GROUP BY file_path
        ORDER BY cnt DESC, file_path
      `);
    }
    const rows = this.stmts.getTopRouteFile.all() as Array<{ file_path: string; cnt: number }>;
    const generated = this.getGeneratedPathsAmong(rows.map(r => r.file_path));
    const filtered = rows.filter(r => !isLowValueFile(r.file_path, generated));
    if (filtered.length === 0) return null;
    const totalRoutes = filtered.reduce((sum, r) => sum + r.cnt, 0);
    const top = filtered[0]!;
    if (totalRoutes < 3 || top.cnt < 3) return null;
    if (top.cnt / totalRoutes < 0.30) return null;
    return { filePath: top.file_path, routeCount: top.cnt, totalRoutes };
  }

  /**
   * Build a URL → handler manifest from the index. Each route node's
   * `references` edge points at the function/method that handles the
   * request. We join them in one pass; the agent gets the canonical
   * routing answer ("POST /users/login → AuthController#login") without
   * having to parse the framework's route DSL itself.
   *
   * Also returns the file with the most handler endpoints — used as the
   * "top handler file" to inline source for, so the agent has both the
   * mapping AND the handler implementations.
   *
   * `limit` caps rows, and a route has a row per symbol it reaches. With
   * `perRoute` it caps routes instead and returns every row of those routes,
   * so one inline handler's many calls can't take other routes' places.
   */
  getRoutingManifest(limit: number = 40, perRoute: boolean = false): {
    entries: Array<{
      url: string;
      handler: string;
      handlerFile: string;
      handlerLine: number;
      handlerKind: string;
      /** The route node itself: where the URL is REGISTERED, not where it is served. */
      routeId: string;
      routeFile: string;
      routeLine: number;
    }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null {
    const key = perRoute ? 'getRoutingManifestPerRoute' : 'getRoutingManifest';
    if (!this.stmts[key]) {
      // Edge kind varies across framework resolvers: Spring/Rails/
      // Laravel/Drupal emit `references`, Express emits `calls`. Accept
      // both — the semantic is the same (route → its handler). A screen in
      // a Vue / Svelte / Astro app is served by a `component`.
      const serves = `e.kind IN ('references', 'calls')
          AND h.kind IN ('function', 'method', 'class', 'constant', 'variable', 'component')`;
      this.stmts[key] = this.db.prepare(`
        SELECT
          r.name AS url,
          r.id AS route_id,
          r.file_path AS route_file,
          r.start_line AS route_line,
          h.name AS handler,
          h.file_path AS handler_file,
          h.start_line AS handler_line,
          h.kind AS handler_kind
        FROM nodes r
        JOIN edges e ON e.source = r.id
        JOIN nodes h ON e.target = h.id
        WHERE r.kind = 'route'
          AND ${serves}
          ${perRoute ? `AND r.id IN (
            SELECT r2.id FROM nodes r2
            WHERE r2.kind = 'route'
              AND EXISTS (SELECT 1 FROM edges e JOIN nodes h ON e.target = h.id WHERE e.source = r2.id AND ${serves})
            ORDER BY r2.file_path, r2.start_line
            LIMIT ?
          )` : ''}
        ORDER BY r.file_path, r.start_line
        ${perRoute ? '' : 'LIMIT ?'}
      `);
    }
    const rows = this.stmts[key]!.all(limit) as Array<{
      url: string; route_id: string; route_file: string; route_line: number;
      handler: string; handler_file: string; handler_line: number; handler_kind: string;
    }>;
    // Drop test/generated handlers — same hygiene as elsewhere.
    const generated = this.getGeneratedPathsAmong(rows.map(r => r.handler_file));
    const filtered = rows.filter(r => !isLowValueFile(r.handler_file, generated));
    if (filtered.length < 3) return null;
    // Identify the file holding the most handlers (the "primary handler file").
    const fileCounts = new Map<string, number>();
    for (const r of filtered) {
      fileCounts.set(r.handler_file, (fileCounts.get(r.handler_file) ?? 0) + 1);
    }
    let topHandlerFile: string | null = null;
    let topHandlerFileCount = 0;
    for (const [file, count] of fileCounts) {
      if (count > topHandlerFileCount) {
        topHandlerFile = file;
        topHandlerFileCount = count;
      }
    }
    return {
      entries: filtered.map(r => ({
        url: r.url,
        handler: r.handler,
        handlerFile: r.handler_file,
        handlerLine: r.handler_line,
        handlerKind: r.handler_kind,
        routeId: r.route_id,
        routeFile: r.route_file,
        routeLine: r.route_line,
      })),
      topHandlerFile,
      topHandlerFileCount,
      totalRoutes: filtered.length,
    };
  }

  /**
   * Get all nodes of a specific kind
   */
  getNodesByKind(kind: NodeKind): Node[] {
    if (!this.stmts.getNodesByKind) {
      this.stmts.getNodesByKind = prepareNodeStatement(this.db, 'SELECT * FROM nodes WHERE kind = ? ORDER BY file_path, start_line, id');
    }
    return this.stmts.getNodesByKind.all(kind);
  }

  /**
   * Stream every node of a kind one at a time (lazy) instead of materializing
   * them all like {@link getNodesByKind}. For unbounded kinds (`function`,
   * `method`) on a symbol-dense project the full array is gigabytes; the
   * dynamic-edge synthesizers only scan-and-filter, so they iterate to keep
   * memory O(1) in the node count rather than O(nodes) (#610).
   */
  *iterateNodesByKind(kind: NodeKind): IterableIterator<Node> {
    // Fresh statement per call (not a cached one): an iterator holds an open
    // cursor, so a shared statement would conflict across overlapping scans.
    // Synthesis uses first/last-match precedence and caps: insertion order
    // changes on sync. idx_nodes_kind streams this canonical order without
    // materializing/sorting all of a large project's methods in memory.
    yield* prepareNodeStatement(this.db, 'SELECT * FROM nodes WHERE kind = ? ORDER BY file_path, start_line, id').iterate(kind);
  }

  /**
   * iterateNodesByKind narrowed to some languages, in the same canonical
   * order — the ORDER BY is total (`id` is unique), so this yields exactly the
   * nodes a caller filtering iterateNodesByKind by language would keep, in the
   * same sequence. A Go pass on a TypeScript monorepo otherwise materialized
   * every method in the project to find a couple of Go ones. Several kinds
   * come interleaved in that one order (the sort then holds only the rows
   * the language filter keeps).
   */
  *iterateNodesByKindIn(kind: NodeKind | readonly NodeKind[], languages: readonly string[]): IterableIterator<Node> {
    const kinds: readonly NodeKind[] = typeof kind === 'string' ? [kind] : kind;
    if (kinds.length === 0 || languages.length === 0) return;
    const kindTest = kinds.length === 1 ? 'kind = ?' : `kind IN (${kinds.map(() => '?').join(', ')})`;
    const stmt = this.db.prepare(
      `SELECT * FROM nodes WHERE ${kindTest} AND language IN (${languages.map(() => '?').join(', ')}) ORDER BY file_path, start_line, id`
    );
    for (const row of stmt.iterate(...kinds, ...languages)) {
      yield rowToNode(row as NodeRow);
    }
  }

  /**
   * The `signature` of each top-level node of these kinds and languages whose
   * text holds one of `names`. A sync asks this about the definitions it changed,
   * so no node is built and nothing is sorted; `names` is the caller's to keep short.
   */
  getTopLevelSignaturesMentioning(kinds: readonly NodeKind[], languages: readonly string[], names: readonly string[]): string[] {
    const marks = (n: number): string => new Array(n).fill('?').join(', ');
    const rows = this.db.prepare(
      `SELECT signature FROM nodes WHERE kind IN (${marks(kinds.length)}) AND language IN (${marks(languages.length)})
       AND qualified_name = name AND (${names.map(() => 'instr(signature, ?) > 0').join(' OR ')})`
    ).all(...kinds, ...languages, ...names) as Array<{ signature: string }>;
    return rows.map((row) => row.signature);
  }

  /**
   * Get all nodes in the database
   */
  getAllNodes(): Node[] {
    const rows = this.db.prepare('SELECT * FROM nodes').all() as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Stream nodes of one language whose `decorators` JSON array contains
   * `decorator`. The LIKE on the JSON text is a cheap index-free pre-filter
   * (a decorator name can appear as a substring of another), so callers must
   * still exact-check `node.decorators.includes(decorator)`. Exists so the
   * kotlin expect/actual synthesizer never materializes the whole node table
   * the way `getAllNodes().filter(...)` did — that array alone OOM'd Node's
   * default heap on a 2M-node graph (#1212).
   */
  *iterateNodesByLanguageWithDecorator(language: Language, decorator: string): IterableIterator<Node> {
    // Fresh statement per call — an iterator holds an open cursor (see
    // iterateNodesByKind).
    const stmt = this.db.prepare(
      "SELECT * FROM nodes WHERE language = ? AND decorators LIKE '%' || ? || '%' ORDER BY file_path, start_line, id"
    );
    for (const row of stmt.iterate(language, `"${decorator}"`)) {
      yield rowToNode(row as NodeRow);
    }
  }

  /**
   * Distinct languages present in the files table. One indexed aggregate —
   * lets the dynamic-edge synthesizers skip passes for languages the project
   * doesn't contain at all (a Kotlin pass has no work on a pure-C repo), so
   * their cost is zero rather than a full-graph scan that finds nothing (#1212).
   */
  getDistinctFileLanguages(): Set<string> {
    const rows = this.db.prepare('SELECT DISTINCT language FROM files').all() as Array<{ language: string }>;
    return new Set(rows.map((r) => r.language));
  }

  /** Whether any function of `language` carries `decorator`: a project's marker for a framework it uses. */
  hasDecoratedFunction(language: Language, decorator: string): boolean {
    return !!this.db.prepare(
      `SELECT 1 FROM nodes WHERE kind = 'function' AND language = ? AND decorators LIKE ? LIMIT 1`
    ).get(language, `%"${decorator}"%`);
  }

  /**
   * Get nodes by exact name match (uses idx_nodes_name index).
   *
   * This is resolution's candidate list, and the ORDER BY is load-bearing for
   * index correctness, not cosmetic (CG-33). When a reference names a symbol
   * that several files define and nothing disambiguates them, resolution binds
   * to the first candidate — so without an ORDER BY the winner was decided by
   * rowid, i.e. by the order files happened to be WRITTEN. A full index writes
   * them in scan order; an incremental sync appends each file as it changes, so
   * the same tree resolved to different edges depending on how the index was
   * built, and a long-lived synced index drifted away from a rebuild of itself
   * (measured at 4.3% of distinct edges, mostly `calls`).
   *
   * `(file_path, start_line)` is a property of the CODE, so both paths now pick
   * the same candidate. The sort is paid once per distinct name per resolution
   * run — ReferenceResolver memoizes this in its nameCache — and the population
   * is capped by AMBIGUOUS_NAME_CEILING (#999).
   */
  getNodesByName(name: string): Node[] {
    if (!this.stmts.getNodesByName) {
      this.stmts.getNodesByName = prepareNodeStatement(
        this.db,
        'SELECT * FROM nodes WHERE name = ? ORDER BY file_path, start_line, id'
      );
    }
    return this.stmts.getNodesByName.all(name);
  }

  /**
   * Nodes whose name starts with `prefix`, by index range scan (a LIKE would
   * skip idx_nodes_name under SQLite's default case-insensitive LIKE).
   */
  getNodesByNamePrefix(prefix: string, limit = 20): Node[] {
    if (!this.stmts.getNodesByNamePrefix) {
      this.stmts.getNodesByNamePrefix = this.db.prepare(
        'SELECT * FROM nodes WHERE name >= ? AND name < ? ORDER BY name LIMIT ?'
      );
    }
    const rows = this.stmts.getNodesByNamePrefix.all(prefix, prefix + '￿', limit) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * The PHP includes built from `$_SERVER['DOCUMENT_ROOT']` (#3298): the import
   * nodes the extractors name `prefix` + the path appended to the web root,
   * each with its file. By index range scan, ordered for a stable reading.
   */
  getPhpDocumentRootIncludes(prefix: string): Array<{ filePath: string; name: string }> {
    if (!this.stmts.getPhpDocumentRootIncludes) {
      this.stmts.getPhpDocumentRootIncludes = this.db.prepare(
        "SELECT file_path AS filePath, name FROM nodes WHERE name >= ? AND name < ? AND kind = 'import' AND language = 'php' ORDER BY name, file_path"
      );
    }
    return this.stmts.getPhpDocumentRootIncludes.all(prefix, prefix + '￿') as Array<{ filePath: string; name: string }>;
  }

  /** File nodes whose basename starts with `prefix`, without a result cap. */
  getFileNodesByNamePrefix(prefix: string): Node[] {
    if (!this.stmts.getFileNodesByNamePrefix) {
      this.stmts.getFileNodesByNamePrefix = this.db.prepare(
        "SELECT * FROM nodes WHERE kind = 'file' AND name >= ? AND name < ? ORDER BY name"
      );
    }
    const rows = this.stmts.getFileNodesByNamePrefix.all(
      prefix,
      prefix + '￿'
    ) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Get nodes by exact qualified name match (uses idx_nodes_qualified_name index)
   */
  getNodesByQualifiedNameExact(qualifiedName: string): Node[] {
    if (!this.stmts.getNodesByQualifiedNameExact) {
      this.stmts.getNodesByQualifiedNameExact = prepareNodeStatement(
        this.db,
        'SELECT * FROM nodes WHERE qualified_name = ? ORDER BY file_path, start_line, id'
      );
    }
    return this.stmts.getNodesByQualifiedNameExact.all(qualifiedName);
  }

  /**
   * Get nodes by name, case-insensitively (seeks the idx_nodes_lower_name
   * expression index).
   *
   * The parameter is lowered in SQL rather than trusted to arrive lowered, so
   * the lookup means the same thing whatever casing a caller hands it. Written
   * as a bare `lower(name) = ?` it silently returned nothing for any input
   * carrying an uppercase letter, and — because SQLite's `lower()` folds ASCII
   * only while JavaScript's `.toLowerCase()` folds Unicode — a caller that
   * pre-lowered in JavaScript could not match a non-ASCII name at all.
   *
   * Note this hardens the query, not its one caller: `matchFuzzy` still lowers
   * in JavaScript before calling, so the non-ASCII gap remains open there.
   */
  getNodesByLowerName(name: string): Node[] {
    if (!this.stmts.getNodesByLowerName) {
      this.stmts.getNodesByLowerName = prepareNodeStatement(
        this.db,
        'SELECT * FROM nodes WHERE lower(name) = lower(?)'
      );
    }
    return this.stmts.getNodesByLowerName.all(name);
  }

  /** Does the index hold any file of this language? One seek on idx_files_language. */
  hasFilesOfLanguage(language: string): boolean {
    if (!this.stmts.hasFilesOfLanguage) {
      this.stmts.hasFilesOfLanguage = this.db.prepare('SELECT 1 FROM files WHERE language = ? LIMIT 1');
    }
    return this.stmts.hasFilesOfLanguage.get(language) !== undefined;
  }

  /**
   * COBOL copybook includes naming `member`: the `import` node the COBOL
   * extractor makes for every `COPY member` and `EXEC SQL INCLUDE member`,
   * matched case-insensitively (COBOL names ignore case), in file/line order.
   *
   * Seeks idx_nodes_lower_name. The unary `+` keeps the planner off the kind
   * and language indexes, which would otherwise read every import (or every
   * COBOL node) in the project to find the few with this name.
   */
  getCobolIncludesByMember(member: string, limit: number): Node[] {
    if (!this.stmts.getCobolIncludesByMember) {
      this.stmts.getCobolIncludesByMember = this.db.prepare(
        "SELECT * FROM nodes WHERE lower(name) = lower(?) AND +kind = 'import' AND +language = 'cobol'"
        + ' ORDER BY file_path, start_line, id LIMIT ?'
      );
    }
    const rows = this.stmts.getCobolIncludesByMember.all(member, limit) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * COBOL file nodes whose basename stem is `member`, case-insensitively —
   * `member.cpy`, `MEMBER.CPY`, `member.cbl`. Every such basename sorts into
   * [`member.`, `member/`) under lower(), so this is a range seek on
   * idx_nodes_lower_name; the unary `+` stops the planner from preferring a
   * walk of every file node in idx_nodes_kind to save the (tiny) sort.
   */
  getCobolFilesByStem(member: string): Node[] {
    if (!this.stmts.getCobolFilesByStem) {
      this.stmts.getCobolFilesByStem = this.db.prepare(
        "SELECT * FROM nodes WHERE lower(name) >= lower(?) || '.' AND lower(name) < lower(?) || '/'"
        + " AND +kind = 'file' AND +language = 'cobol' ORDER BY file_path"
      );
    }
    const rows = this.stmts.getCobolFilesByStem.all(member, member) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Search nodes by name using FTS with fallback to LIKE for better matching
   *
   * Search strategy:
   * 1. Try FTS5 prefix match (query*) for word-start matching
   * 2. If no results, try LIKE for substring matching (e.g., "signIn" finds "signInWithGoogle")
   * 3. Score results based on match quality
   */
  searchNodes(query: string, options: SearchOptions = {}): SearchResult[] {
    const { limit = 100, offset = 0 } = options;

    // Parse field-qualified bits out of the raw query (kind:, lang:,
    // path:, name:). Anything not recognised stays in `text` and goes
    // to FTS unchanged. Filters compose with the SearchOptions arg —
    // both are applied (intersection-style).
    const parsed = parseQuery(query);
    const mergedKinds =
      parsed.kinds.length > 0
        ? Array.from(new Set([...(options.kinds ?? []), ...parsed.kinds]))
        : options.kinds;
    const mergedLanguages =
      parsed.languages.length > 0
        ? Array.from(new Set([...(options.languages ?? []), ...parsed.languages]))
        : options.languages;
    // `path:` and `name:` are hard filters, and every candidate source below
    // applies them before its own limit and offset. Applied only to the final
    // list, they found nothing whenever the rows that filled the limit all
    // lay elsewhere, so a match was shown only at a larger limit (#2254).
    const filters = fieldFiltersOf(parsed);
    // When no symbol's name passes `name:`, or no symbol's file passes `path:`,
    // nothing can: answer now, rather than let every source below read all
    // its candidates to find none.
    if (filters && !this.fieldFiltersCanMatch(filters)) return [];
    // The text portion drives FTS/LIKE; if all the user typed was
    // filters (`kind:function`), we still need *some* candidate set,
    // so synthesise an empty-text path that returns everything matching
    // the filters.
    const text = parsed.text;
    const kinds = mergedKinds;
    const languages = mergedLanguages;

    // First try FTS5 with prefix matching (skip if FTS5 not available, #1532)
    let results = text
      ? (this._fts5Available !== false ? this.searchNodesFTS(text, { kinds, languages, limit, offset }, filters) : [])
      // Over-fetch by 5× when running filter-only (no text): the pool is
      // re-ranked below, and the extra rows give that ranking room to work.
      : this.searchAllByFilters({ kinds, languages, limit: limit * 5, offset }, filters);

    // If no FTS results, try LIKE-based substring search
    if (results.length === 0 && text.length >= 2 && !options.indexedTextOnly) {
      results = this.searchNodesLike(text, { kinds, languages, limit, offset }, filters);
    }

    // The members object literals list by name (#3408), for a caller that
    // asked for them. Beside nodes that matched, only the members the query
    // names whole; when nothing matched, any it finds, and before the guess
    // below: a listed name is a match, the nearest spelling is not.
    let listed: SearchResult[] = [];
    if (options.listedMembers && text && (!kinds || kinds.length === 0 || kinds.includes('field'))) {
      listed = this.findObjectMembers(text, { limit })
        .filter((r) => !languages || languages.length === 0 || languages.includes(r.node.language));
      if (results.length > 0) listed = listed.filter((r) => r.score >= LISTED_MEMBER_WHOLE_NAME_SCORE);
    }

    // Final fuzzy fallback: scan all known names and keep those within
    // a tight Levenshtein distance. Only fires when both FTS and LIKE
    // returned nothing AND there's a text portion long enough to be
    // worth fuzzing (1-char queries would match too much).
    if (results.length === 0 && listed.length === 0 && text.length >= 3 && !options.indexedTextOnly) {
      results = this.searchNodesFuzzy(text, { kinds, languages, limit }, filters);
    }

    // Supplement: ensure exact name matches are always candidates.
    // BM25 can bury short exact-match names (e.g. "getBean") under hundreds of
    // compound names (e.g. "getBeanDescriptor") in large codebases,
    // pushing them past the FTS fetch limit before post-hoc scoring can help.
    // Use the max BM25 score as the base so the nameMatchBonus (exact=30 vs
    // prefix=20) actually differentiates them after rescoring.
    //
    // Whole-name equality MUST be written as `lower(name) = lower(?)` so it
    // seeks `idx_nodes_lower_name`. The equivalent `name = ? COLLATE NOCASE`
    // matches no index — `idx_nodes_name` is BINARY-collated and the expression
    // index only matches the same expression — and degrades to a full table
    // scan. The `LIMIT 20` does not rescue it: SQLite can only stop early once
    // it has produced 20 rows, and this runs once per query term, most of which
    // name nothing in the corpus. Measured per term on an unmatched term:
    // 0.08ms on gin (2.5k nodes), 0.39ms on excalidraw (11k), 2.4ms on django
    // (62k) — and growing with the corpus, where the seek is flat at ~0.002ms.
    // Lowering the parameter in SQL rather than in JS is deliberate: SQLite's
    // `lower()` and NOCASE both fold ASCII only, while JS `.toLowerCase()`
    // folds Unicode, which would silently stop matching non-ASCII names.
    if (results.length > 0 && query) {
      const existingIds = new Set(results.map(r => r.node.id));
      const maxFtsScore = Math.max(...results.map(r => r.score));
      const terms = query.split(/\s+/).filter(t => t.length >= 2);
      for (const term of terms) {
        let sql = 'SELECT * FROM nodes WHERE lower(name) = lower(?)';
        const params: (string | number)[] = [term];
        if (kinds && kinds.length > 0) {
          sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
          params.push(...kinds);
        }
        if (languages && languages.length > 0) {
          sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
          params.push(...languages);
        }
        if (filters) sql += fieldFilterSql(filters, params);
        const rows = filters
          ? this.readFilteredPage<NodeRow>(sql, params, filters, 20, 0)
          : this.db.prepare(`${sql} LIMIT 20`).all(...params) as NodeRow[];
        for (const row of rows) {
          if (!existingIds.has(row.id)) {
            results.push({ node: rowToNode(row), score: maxFtsScore });
            existingIds.add(row.id);
          }
        }
      }
    }

    if (listed.length > 0) results = [...results, ...listed];

    // The filters once more, before the cut below: every source above has
    // applied them already, so this only guards against a candidate source
    // that someday doesn't. (The listed members above are such a source.)
    if (filters) {
      results = results.filter((r) => passesFieldFilters(r.node.name, r.node.filePath, filters));
    }

    // Apply multi-signal scoring
    if (results.length > 0 && (text || query)) {
      const scoringQuery = text || query;
      const isDeprioritizedPath = this.getDeprioritizedPathSnapshot();
      results = results.map(r => {
        // A path the project de-prioritized is saying its symbol NAMES are not
        // the answer, so the exact-name bonus has to be damped too. The -15 path
        // penalty alone cannot do it: the bonus is additive and larger (measured
        // on #982's repro, a `usage()` helper sat at 74.8 vs 51.2 for the top
        // product symbol — -15 lands at 59.8, still ahead). Damped, not zeroed,
        // so the tree stays findable when it genuinely is what you asked for.
        // Evaluated once per result and reused, from a snapshot that read the
        // config once for the whole loop.
        const deprioritized = isDeprioritizedPath?.(r.node.filePath) ?? false;
        const nameBonus = nameMatchBonus(r.node.name, scoringQuery);
        return {
          ...r,
          score: r.score
            + kindBonus(r.node.kind)
            + scorePathRelevance(r.node.filePath, scoringQuery, this.projectNameTokens, deprioritized)
            + (deprioritized ? Math.round(nameBonus * DEPRIORITIZED_NAME_BONUS_SCALE) : nameBonus),
        };
      });
      results.sort((a, b) => b.score - a.score);
      // Trim to requested limit after rescoring
      if (results.length > limit) {
        results = results.slice(0, limit);
      }
    }

    return results;
  }

  /**
   * One page of the rows `sql` returns that pass `filters`: up to `limit` of
   * them, after skipping the first `offset` that pass, so a source's limit and
   * offset count only what the filters let through. `sql` has no LIMIT or
   * OFFSET of its own. Its rows are streamed and the read stops once the page
   * is full, so a selective filter holds none of the rows it rejects. Searches
   * without these filters keep SQLite's LIMIT and OFFSET instead, whose
   * reading of a negative limit (no limit) this follows.
   */
  private readFilteredPage<T extends { name: string; file_path: string }>(
    sql: string,
    params: (string | number)[],
    filters: FieldFilters,
    limit: number,
    offset: number,
  ): T[] {
    const page: T[] = [];
    if (limit === 0) return page;
    let skipped = 0;
    for (const row of this.db.prepare(sql).iterate(...params) as IterableIterator<T>) {
      if (!passesFieldFilters(row.name, row.file_path, filters)) continue;
      if (skipped < offset) {
        skipped++;
        continue;
      }
      page.push(row);
      if (page.length === limit) break;
    }
    return page;
  }

  /**
   * Match-everything path used when the user supplied only field
   * filters (`kind:function lang:typescript`) with no text. Returns
   * candidates ordered by name, a page of those the `path:`/`name:`
   * filters let through when there are any.
   */
  private searchAllByFilters(
    options: { kinds?: NodeKind[]; languages?: Language[]; limit: number; offset: number },
    filters?: FieldFilters,
  ): SearchResult[] {
    const { kinds, languages, limit, offset } = options;
    let sql = 'SELECT * FROM nodes WHERE 1=1';
    const params: (string | number)[] = [];
    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }
    if (languages && languages.length > 0) {
      sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }
    if (filters) sql += fieldFilterSql(filters, params);
    sql += ' ORDER BY name';
    const rows = filters
      ? this.readFilteredPage<NodeRow>(sql, params, filters, limit, offset)
      : this.db.prepare(`${sql} LIMIT ? OFFSET ?`).all(...params, limit, offset) as NodeRow[];
    return rows.map((row) => ({ node: rowToNode(row), score: 1 }));
  }

  /**
   * Fuzzy fallback: when zero FTS/LIKE hits, try an edit-distance
   * sweep over the distinct symbol-name set. Caps `maxDist` at 2 so
   * `getUssr` finds `getUser` but `process` doesn't match `prosody`.
   * Bounded edit distance keeps each comparison cheap; the per-query
   * scan is O(distinct-name-count) which is far smaller than total
   * node count on any real codebase.
   */
  private searchNodesFuzzy(
    text: string,
    options: { kinds?: NodeKind[]; languages?: Language[]; limit: number },
    filters?: FieldFilters,
  ): SearchResult[] {
    const { kinds, languages, limit } = options;
    const lowered = text.toLowerCase();
    const maxDist = lowered.length <= 4 ? 1 : 2;

    // The distinct name list, lowercased, read once until the database
    // changes: this fallback runs for every query word that FTS and LIKE both
    // miss, which is most words of a pasted log, and the DISTINCT scan alone
    // took ~150 ms a call on a 560k-node index (#2620). Inside a transaction
    // it is read fresh, as before.
    const { names, lowered: loweredNames, starts } = this.fuzzyNames();
    const candidates: Array<{ name: string; dist: number }> = [];
    for (let i = 0; i < names.length; i++) {
      // An edit distance is at least the length difference, so a name outside
      // this window could never pass the bound: skipping it changes nothing.
      const end = starts[i + 1]! - 1;
      if (Math.abs(end - starts[i]! - lowered.length) > maxDist) continue;
      const dist = boundedEditDistance(loweredNames.slice(starts[i]!, end), lowered, maxDist);
      if (dist <= maxDist) candidates.push({ name: names[i]!, dist });
    }
    candidates.sort((a, b) => a.dist - b.dist);

    // Cap the per-name follow-up queries. Each survivor triggers a
    // separate `SELECT * FROM nodes WHERE name = ?`; without this cap
    // a project with many similar names (`getUser1`, `getUser2`...)
    // could fan out far beyond `limit` queries before the inner-loop
    // limit kicks in. With `path:`/`name:` filters the cap could be spent on
    // names whose symbols all lie outside them, ahead of the one that
    // matches (#2254), so a filtered search looks names up until it has
    // `limit` results, skipping without a lookup each name `name:` rules out.
    // Every lookup is an index seek on one name.
    const FUZZY_FOLLOWUP_CAP = Math.max(limit * 2, 50);
    const cappedCandidates = filters ? candidates : candidates.slice(0, FUZZY_FOLLOWUP_CAP);

    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const c of cappedCandidates) {
      if (results.length >= limit) break;
      if (filters && !passesNameFilters(c.name, filters)) continue;
      let sql = 'SELECT * FROM nodes WHERE name = ?';
      const params: (string | number)[] = [c.name];
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }
      if (languages && languages.length > 0) {
        sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
        params.push(...languages);
      }
      if (filters) sql += fieldFilterSql(filters, params);
      const rows = filters
        ? this.readFilteredPage<NodeRow>(sql, params, filters, 5, 0)
        : this.db.prepare(`${sql} LIMIT 5`).all(...params) as NodeRow[];
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        // Lower the score for each edit step away from the query so
        // exact-match fallbacks (dist 0) outrank dist-2 typos.
        results.push({ node: rowToNode(row), score: 1 / (1 + c.dist) });
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  /** Bounded miss diagnostics, independent of relevance filters and ranking. */
  getExploreMissDiagnostics(query: string): {
    matched: string[]; unmatched: string[]; candidates: string[]; limited: boolean;
  } {
    const words = [...new Set((query.match(/[\p{L}\p{N}]+/gu) ?? []).map(w => w.toLowerCase()))];
    const checked = words.filter(w => w.length <= 64).slice(0, 16);
    const limited = checked.length !== words.length;
    if (checked.length === 0) return { matched: [], unmatched: [], candidates: [], limited };

    // EXISTS uses FTS postings and the segment primary key, never source scans.
    // Vocab rows can outlive deleted definitions, so verify them against nodes.
    // An index from before schema v7 has no vocab: FTS alone answers (#2913).
    const vocab = this.hasSchema('name_segment_vocab');
    const rows = this.db.prepare(`
      WITH words(word, pattern) AS (VALUES ${checked.map(() => '(?, ?)').join(', ')})
      SELECT word, (
        EXISTS (SELECT 1 FROM nodes_fts WHERE nodes_fts MATCH pattern)${vocab ? `
        OR EXISTS (
          SELECT 1 FROM name_segment_vocab v WHERE v.segment = word
          AND EXISTS (SELECT 1 FROM nodes n WHERE n.name = v.name AND n.kind NOT IN ('file', 'import'))
        )` : ''}
      ) AS matched FROM words
    `).all(...checked.flatMap(w => [w, `{name qualified_name signature docstring} : "${w}"*`])) as
      Array<{ word: string; matched: number }>;

    const names = this.db.prepare(`${vocab ? `
      SELECT name FROM (
        SELECT v.name FROM name_segment_vocab v
        WHERE v.segment IN (${checked.map(() => '?').join(', ')})
        AND EXISTS (SELECT 1 FROM nodes n WHERE n.name = v.name AND n.kind NOT IN ('file', 'import'))
        LIMIT 12
      )
      UNION ALL` : ''}
      SELECT name FROM (
        SELECT n.name FROM nodes_fts JOIN nodes n ON n.rowid = nodes_fts.rowid
        WHERE nodes_fts MATCH ? AND n.kind NOT IN ('file', 'import')
        LIMIT 12
      )
    `).all(...(vocab ? checked : []), `name : (${checked.map(w => `"${w}"*`).join(' OR ')})`) as Array<{ name: string }>;
    return {
      matched: rows.filter(r => r.matched).map(r => r.word),
      unmatched: rows.filter(r => !r.matched).map(r => r.word),
      candidates: [...new Set(names.map(r => r.name))].slice(0, 12),
      limited,
    };
  }

  /**
   * Which of `names` the index has never seen: no node is called that, in any
   * case, and no indexed name, qualified name, signature or docstring has a
   * word starting with it. A file's path is its qualified name, so a folder or
   * file named that counts as seen too. Explore uses this to say plainly that
   * a name the query spelled is not in the index (#2462).
   *
   * A qualified name (`app.handle`, `pkg::run`) is asked about by its last
   * segment: the index does not always record the receiver it was written on
   * — express's `app.handle = function handle(…)` is indexed as `handle` — so
   * only a member it has never seen makes the whole name unseen.
   *
   * Bounded like `getExploreMissDiagnostics`: two index probes per name (the
   * lower(name) index and FTS postings), never a source scan, at most 16 names.
   */
  getUnseenNames(names: readonly string[]): string[] {
    const checked = [...new Set(names)].filter((n) => n.length > 0 && n.length <= 128).slice(0, 16);
    if (checked.length === 0) return [];
    if (!this.stmts.unseenName) {
      this.stmts.unseenName = this.db.prepare(`
        SELECT EXISTS (SELECT 1 FROM nodes WHERE lower(name) = lower(?))
          OR EXISTS (SELECT 1 FROM nodes_fts WHERE nodes_fts MATCH ?) AS seen
      `);
    }
    const stmt = this.stmts.unseenName;
    return checked.filter((name) => {
      const member = name.split(/::|\./).pop()!;
      // FTS splits the phrase on everything but letters and digits, so a
      // snake_case name is matched as the words it is made of.
      const phrase = member.replace(/"/g, '');
      if (phrase.length === 0) return false;
      const row = stmt.get(member, `{name qualified_name signature docstring} : "${phrase}"*`) as { seen: number };
      return !row.seen;
    });
  }

  /**
   * FTS5 search with prefix matching
   */
  private searchNodesFTS(query: string, options: SearchOptions, filters?: FieldFilters): SearchResult[] {
    const { kinds, languages, limit = 100, offset = 0 } = options;

    // Add prefix wildcard for better matching (e.g., "auth" matches "AuthService", "authenticate")
    // Escape special FTS5 characters and add prefix wildcard.
    //
    // `::` is a qualifier separator in Rust/C++/Ruby, not a token char,
    // so treat it as whitespace before the strip step. Otherwise queries
    // like `stage_apply::run` collapse to `stage_applyrun` (the colons
    // are stripped without splitting) and find nothing. See #173.
    //
    // The other FTS5 syntax characters separate words too, as they do in
    // the index, which splits text at anything but letters and digits:
    // `leaf(entry)` is stored as `leaf` and `entry`. Dropping them glued a
    // pasted call into one word no symbol has (`leafentry`, #2971).
    const ftsQuery = query
      .replace(/::/g, ' ') // Rust/C++/Ruby qualifier separator
      .replace(/['"*():^]/g, ' ') // FTS5 syntax characters separate words
      .split(/\s+/)
      .filter(term => term.length > 0)
      // Strip FTS5 boolean operators to prevent query manipulation
      .filter(term => !/^(AND|OR|NOT|NEAR)$/i.test(term))
      .map(term => `"${term}"*`) // Prefix match each term
      .join(' OR ');

    if (!ftsQuery) {
      return [];
    }

    // BM25 column weights: id=0, name=20, qualified_name=5, docstring=1, signature=2
    // Heavy name weight ensures exact/prefix name matches rank above incidental
    // mentions in long docstrings or qualified names of nested symbols.
    // Fetch 5x requested limit so post-hoc rescoring (kindBonus, pathRelevance,
    // nameMatchBonus) can promote results that BM25 alone undervalues.
    const ftsLimit = Math.max(limit * 5, 100);

    // Joined on rowid: nodes_fts is external-content over nodes with
    // content_rowid='rowid', so its `id` column is read back from the very row
    // the rowid names. The integer key gives the same rows without a lookup
    // through the TEXT id index for each match, which roughly halves this
    // query on a large index, where explore runs it once or twice for every
    // query word (#2620). CROSS JOIN keeps nodes_fts the outer loop, as it was:
    // on a small index the planner would otherwise scan nodes and probe FTS
    // once per node.
    let sql = `
      SELECT nodes.*, bm25(nodes_fts, 0, 20, 5, 1, 2) as score
      FROM nodes_fts
      CROSS JOIN nodes ON nodes.rowid = nodes_fts.rowid
      WHERE nodes_fts MATCH ?
    `;

    const params: (string | number)[] = [ftsQuery];

    if (kinds && kinds.length > 0) {
      sql += ` AND nodes.kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    if (languages && languages.length > 0) {
      sql += ` AND nodes.language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }

    if (filters) sql += fieldFilterSql(filters, params);
    sql += ' ORDER BY score';

    try {
      let rows: (NodeRow & { score: number })[];
      if (filters) {
        rows = this.readFilteredPage(sql, params, filters, ftsLimit, offset);
      } else {
        sql += ' LIMIT ? OFFSET ?';
        params.push(ftsLimit, offset);
        rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];
      }
      return rows.map((row) => ({
        node: rowToNode(row),
        score: Math.abs(row.score), // bm25 returns negative scores
      }));
    } catch {
      // FTS query failed, return empty
      return [];
    }
  }

  /**
   * LIKE-based substring search for cases where FTS doesn't match
   * Useful for camelCase matching (e.g., "signIn" finds "signInWithGoogle")
   */
  private searchNodesLike(query: string, options: SearchOptions, filters?: FieldFilters): SearchResult[] {
    const { kinds, languages, limit = 100, offset = 0 } = options;

    // This runs when FTS found nothing, and a word FTS can't find is usually
    // in no name at all: most words of a pasted log or document. Each scan
    // read every node, about 120 ms on a 560k-node index (#2620). A word of
    // ASCII letters and digits can only match inside a name, or inside one
    // run of such characters in a qualified name, and lowercasing keeps those
    // runs whole, so when neither lowercased list holds it there is nothing
    // to find. Any other word is scanned as before.
    if (/^[A-Za-z0-9]+$/.test(query)) {
      const runs = this.memoizedRead('qualifiedNameRuns', () => this.readQualifiedNameRuns());
      if (runs !== null) {
        const word = query.toLowerCase();
        if (!this.fuzzyNames().lowered.includes(word) && !runs.includes(word)) return [];
      }
    }

    let sql = `
      SELECT nodes.*,
        CASE
          WHEN name = ? THEN 1.0
          WHEN name LIKE ? THEN 0.9
          WHEN name LIKE ? THEN 0.8
          WHEN qualified_name LIKE ? THEN 0.7
          ELSE 0.5
        END as score
      FROM nodes
      WHERE (
        name LIKE ? OR
        qualified_name LIKE ? OR
        name LIKE ?
      )
    `;

    // Pattern variants for better matching
    const exactMatch = query;
    const startsWith = `${query}%`;
    const contains = `%${query}%`;

    const params: (string | number)[] = [
      exactMatch,     // Exact match score
      startsWith,     // Starts with score
      contains,       // Contains score
      contains,       // Qualified name score
      contains,       // WHERE: name contains
      contains,       // WHERE: qualified_name contains
      startsWith,     // WHERE: name starts with
    ];

    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    if (languages && languages.length > 0) {
      sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }

    if (filters) sql += fieldFilterSql(filters, params);
    sql += ' ORDER BY score DESC, length(name) ASC';

    let rows: (NodeRow & { score: number })[];
    if (filters) {
      rows = this.readFilteredPage(sql, params, filters, limit, offset);
    } else {
      sql += ' LIMIT ? OFFSET ?';
      params.push(limit, offset);
      rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];
    }

    return rows.map((row) => ({
      node: rowToNode(row),
      score: row.score,
    }));
  }

  /**
   * Find nodes by exact name match
   *
   * Used for hybrid search - looks up symbols by exact name or case-insensitive match.
   * Returns high-confidence matches for known symbol names extracted from query.
   *
   * @param names - Array of symbol names to look up
   * @param options - Search options (kinds, languages, limit)
   * @returns SearchResult array with exact matches scored at 1.0
   */
  findNodesByExactName(names: string[], options: SearchOptions = {}): SearchResult[] {
    if (names.length === 0) return [];

    const { kinds, languages, limit = 50 } = options;

    // Two-pass approach to handle common names (e.g., "run" has 40+ matches):
    // Pass 1: Find which files contain distinctive (rare) symbols from the query.
    // Pass 2: Query each name, boosting results that co-locate with distinctive symbols.

    // Pass 1: Find files containing each queried name, identify distinctive names
    //
    // Both passes spell whole-name equality as `lower(name) = lower(?)` so they
    // seek `idx_nodes_lower_name` — see the note in `searchNodes` for why the
    // `name = ? COLLATE NOCASE` form full-scans instead. This path is the one
    // that hurts most: it runs both passes for every symbol extracted from the
    // query, and extraction is generous, so most of those names are absent from
    // the corpus and never reach either LIMIT.
    const nameToFiles = new Map<string, Set<string>>();
    for (const name of names) {
      let sql = 'SELECT DISTINCT file_path FROM nodes WHERE lower(name) = lower(?)';
      const params: (string | number)[] = [name];
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }
      sql += ' LIMIT 100';
      const rows = this.db.prepare(sql).all(...params) as { file_path: string }[];
      nameToFiles.set(name.toLowerCase(), new Set(rows.map(r => r.file_path)));
    }

    // Distinctive names are those with fewer than 10 file matches (e.g., "scrapeLoop" = 1 file)
    const distinctiveFiles = new Set<string>();
    for (const [, files] of nameToFiles) {
      if (files.size > 0 && files.size < 10) {
        for (const f of files) distinctiveFiles.add(f);
      }
    }

    // Pass 2: Query each name with per-name limit, scoring by co-location
    const perNameLimit = Math.max(8, Math.ceil(limit / names.length));
    const allResults: SearchResult[] = [];
    const seenIds = new Set<string>();

    for (const name of names) {
      let sql = `
        SELECT nodes.*, 1.0 as score
        FROM nodes
        WHERE lower(name) = lower(?)
      `;
      const params: (string | number)[] = [name];

      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }

      if (languages && languages.length > 0) {
        sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
        params.push(...languages);
      }

      // Fetch enough to find co-located results among common names
      sql += ' LIMIT ?';
      params.push(Math.max(perNameLimit * 3, 50));

      const rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];
      const nameResults: SearchResult[] = [];
      for (const row of rows) {
        const node = rowToNode(row);
        if (seenIds.has(node.id)) continue;
        // Boost results in files that also contain distinctive symbols
        const coLocationBoost = distinctiveFiles.has(node.filePath) ? 20 : 0;
        nameResults.push({ node, score: row.score + coLocationBoost });
      }

      // Sort by score (co-located first), take per-name limit
      nameResults.sort((a, b) => b.score - a.score);
      for (const r of nameResults.slice(0, perNameLimit)) {
        seenIds.add(r.node.id);
        allResults.push(r);
      }
    }

    // Sort all results by score so co-located results bubble up
    allResults.sort((a, b) => b.score - a.score);
    return allResults.slice(0, limit);
  }

  /**
   * The members of object literals that are listed by name and hold `term`'s
   * words (#3408), each as the `field` node a documented member has: its name,
   * the path of what holds it, its file and its lines. Read from the list the
   * owner keeps (object_members), so none of them is a row of `nodes` and no
   * edge reaches one. `getNodeById` reads one back by the id given here.
   *
   * Closest names first. The text index says which lists hold the words and
   * each list is then read for the members, so the work is bounded by how much
   * list is read ({@link QueryBuilder.OBJECT_MEMBER_SCAN_CHARS}), whatever the
   * word and however many lists hold it.
   */
  findObjectMembers(term: string, options: { limit?: number; budget?: ObjectMemberScanBudget } = {}): SearchResult[] {
    const limit = options.limit ?? 20;
    const budget = options.budget ?? { chars: QueryBuilder.OBJECT_MEMBER_SCAN_CHARS };
    if (limit <= 0 || this._fts5Available === false || !this.hasSchema('object_members_fts')) return [];
    const words = memberNameWords(term);
    if (words.length === 0) return [];
    // Every word but the last whole, the last as the start of one: `"session" AND "idle"*`.
    const match = words.map((word, i) => (i === words.length - 1 ? `"${word}"*` : `"${word}"`)).join(' AND ');
    const results: SearchResult[] = [];
    let whole = 0;
    if (budget.chars <= 0 || (budget.rows ?? 1) <= 0) return results;
    try {
      const rows = this.objectMemberRows().iterate(match) as IterableIterator<NodeRow & { member_list: number }>;
      for (const row of rows) {
        const list = this.objectMemberList(row.member_list, budget);
        if (!list) continue;
        const owner = rowToNode(row);
        for (const member of findListedMembers(list.names, list.lines, words, limit, list.lower)) {
          if (member.match === 3) whole++;
          results.push({ node: this.memberNode(owner, member), score: member.match * (LISTED_MEMBER_WHOLE_NAME_SCORE / 3) });
        }
        if (whole >= limit || budget.chars <= 0 || (budget.rows ?? 1) <= 0) break;
      }
    } catch {
      // The text index could not be read: no members, as for a search of nodes.
      return [];
    }
    // Stable, so equals stay in the order of their lists and of the source.
    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * The listed members whose names hold two or more of `terms`, as
   * {@link findObjectMembers} gives one term's (#3408): those that hold the
   * most terms first. The text index gives the lists that hold two of the
   * terms anywhere, and each is read for the names that hold two themselves.
   */
  findObjectMembersHoldingTwo(terms: readonly string[], options: { limit?: number; budget?: ObjectMemberScanBudget } = {}): SearchResult[] {
    const limit = options.limit ?? 20;
    const budget = options.budget ?? { chars: QueryBuilder.OBJECT_MEMBER_SCAN_CHARS };
    if (limit <= 0 || this._fts5Available === false || !this.hasSchema('object_members_fts')) return [];
    const words = terms.map(memberNameWords).filter((w) => w.length > 0);
    if (words.length < 2) return [];
    const each = words.map((w) => `(${w.map((word, i) => (i === w.length - 1 ? `"${word}"*` : `"${word}"`)).join(' AND ')})`);
    const pairs: string[] = [];
    for (let a = 0; a < each.length; a++) {
      for (let b = a + 1; b < each.length; b++) pairs.push(`(${each[a]} AND ${each[b]})`);
    }
    const results: SearchResult[] = [];
    if (budget.chars <= 0 || (budget.rows ?? 1) <= 0) return results;
    try {
      const rows = this.objectMemberRows().iterate(pairs.join(' OR ')) as IterableIterator<NodeRow & { member_list: number }>;
      for (const row of rows) {
        const list = this.objectMemberList(row.member_list, budget);
        if (!list) continue;
        const owner = rowToNode(row);
        for (const member of findListedMembersHoldingTwo(list.names, list.lines, words, limit, list.lower)) {
          results.push({ node: this.memberNode(owner, member), score: 20 + member.match * 10 });
        }
        if (results.length >= limit || budget.chars <= 0 || (budget.rows ?? 1) <= 0) break;
      }
    } catch {
      return [];
    }
    return results.slice(0, limit);
  }

  /**
   * The node a member found in a list is answered with: its own `field` node
   * when it has one, read by where the list says it is, and otherwise what
   * the list says of it.
   */
  private memberNode(owner: Node, member: ListedMember): Node {
    if (member.hasNode) {
      this.stmts.getFieldAt ??= prepareNodeStatement(
        this.db,
        "SELECT * FROM nodes WHERE file_path = ? AND name = ? AND start_line = ? AND kind = 'field' ORDER BY start_column, id LIMIT 1"
      );
      const stored = this.stmts.getFieldAt.get(owner.filePath, member.name, member.startLine) as Node | undefined;
      if (stored) return stored;
    }
    return listedMemberNode(owner, member);
  }

  /**
   * The lists a text-index query matches, each with its owner's row: joined
   * on rowid, as searchNodesFTS is, the list's row the outer loop. The two
   * strings of a list are megabytes for a table of data, and are read apart
   * ({@link objectMemberList}), once for a question.
   */
  private objectMemberRows(): SqliteStatement {
    this.stmts.findObjectMembers ??= this.db.prepare(`
      SELECT object_members.id AS member_list, nodes.*
      FROM object_members_fts
      CROSS JOIN object_members ON object_members.id = object_members_fts.rowid
      CROSS JOIN nodes ON nodes.id = object_members.owner
      WHERE object_members_fts MATCH ?
      ORDER BY object_members_fts.rowid
    `);
    return this.stmts.findObjectMembers;
  }

  /**
   * One list's two strings, and its names in small letters. Read from the
   * database the first time under `budget`, which is charged its length;
   * a later read costs the scan alone and is charged a quarter of it.
   */
  private objectMemberList(id: number, budget: ObjectMemberScanBudget): { lines: string; names: string; lower: string } | null {
    const kept = budget.lists?.get(id);
    if (kept) {
      budget.chars -= kept.names.length >> 2;
      return kept;
    }
    this.stmts.getObjectMemberList ??= this.db.prepare('SELECT lines, names FROM object_members WHERE id = ?');
    const row = this.stmts.getObjectMemberList.get(id) as { lines: string; names: string } | undefined;
    if (!row) return null;
    const list = { lines: row.lines, names: row.names, lower: row.names.toLowerCase() };
    budget.chars -= list.names.length;
    budget.rows = (budget.rows ?? QueryBuilder.OBJECT_MEMBER_SCAN_LISTS) - 1;
    (budget.lists ??= new Map()).set(id, list);
    return list;
  }

  /**
   * As much listed-name text as one {@link findObjectMembers} call reads: a
   * few milliseconds of it. A word that is in the names of more lists than
   * this gets the closest members of the first lists read. A caller that asks
   * for several terms hands each call the same {@link ObjectMemberScanBudget},
   * and the whole question then reads no more than one call may.
   */
  static readonly OBJECT_MEMBER_SCAN_CHARS = 4_000_000;

  /**
   * As many lists as one call, or one question, reads from the database. A
   * name is in few lists and is found among them; a word that is in thousands
   * (`id`, `name`) gets the closest members of the first of them.
   */
  static readonly OBJECT_MEMBER_SCAN_LISTS = 256;

  /**
   * Find nodes whose name contains a substring (LIKE-based).
   * Useful for CamelCase-part matching where FTS fails because
   * e.g. "TransportSearchAction" is one FTS token, not matchable by "Search"*.
   *
   * Results are ordered by name length (shorter = more likely to be the core type).
   */
  findNodesByNameSubstring(
    substring: string,
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): SearchResult[] {
    const { kinds, languages, limit = 30, excludePrefix } = options;

    let sql = `
      SELECT nodes.*, 1.0 as score
      FROM nodes
      WHERE name LIKE ?
    `;
    const params: (string | number)[] = [`%${substring}%`];

    // Exclude prefix matches (handled by FTS-based prefix search in Step 2b)
    if (excludePrefix) {
      sql += ` AND name NOT LIKE ?`;
      params.push(`${substring}%`);
    }

    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    if (languages && languages.length > 0) {
      sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }

    sql += ' ORDER BY length(name) ASC LIMIT ?';
    params.push(limit);

    // Explore asks this four times for every word of its query, and the
    // leading `%` makes each one a scan of every node of those kinds (#2620).
    // The in-memory index answers with the same rows in the same order: ties
    // in length come out in the order SQLite's plan for this very statement
    // reads rows, the kind index's or the table's. Anything it can't answer
    // exactly (no kind filter, a language filter, a `%` in the word, another
    // plan, a transaction) is asked of SQLite.
    if (kinds && kinds.length > 0 && !(languages && languages.length > 0)) {
      const index = this.memoizedRead('nameSubstringIndex', () => this.readNameSubstringIndex());
      const order = index ? this.substringScanOrder(index, sql, params, excludePrefix ? 2 : 1) : null;
      const rowids = order ? searchNameSubstring(index!.index, substring, kinds, excludePrefix === true, limit, order) : null;
      if (rowids) {
        return this.getNodeRowsByRowid(rowids).map((row) => ({ node: rowToNode(row), score: 1.0 }));
      }
    }

    const rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];
    return rows.map((row) => ({
      node: rowToNode(row),
      score: row.score,
    }));
  }

  /**
   * The order SQLite's plan for a substring lookup reads candidate rows in,
   * which is the order its ORDER BY leaves ties of equal length in: the kind
   * index's (kind, file_path, start_line, id), or the table's (rowid). Which
   * one depends on the statistics — a small index is scanned whole — so it is
   * asked of SQLite once per statement shape. Null for any other plan.
   */
  private substringScanOrder(
    memo: { index: NameSubstringIndex; plans: Map<string, ScanOrder | null> },
    sql: string,
    params: readonly (string | number)[],
    patternCount: number,
  ): ScanOrder | null {
    // The patterns (the first `patternCount` parameters) can't change the
    // plan, since a leading `%` uses no index; the kinds and the limit can.
    const key = `${sql}\u0000${params.slice(patternCount).join('\u0000')}`;
    let order = memo.plans.get(key);
    if (order === undefined) {
      order = null;
      try {
        const details = (this.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((row) => row.detail)
          .filter((detail) => /^(SCAN|SEARCH) (TABLE )?nodes\b/.test(detail));
        if (details.length === 1) {
          if (/^SEARCH (TABLE )?nodes USING (COVERING )?INDEX idx_nodes_kind \(/.test(details[0]!)) order = 'index';
          else if (/^SCAN (TABLE )?nodes$/.test(details[0]!)) order = 'rowid';
        }
      } catch {
        order = null;
      }
      memo.plans.set(key, order);
    }
    return order;
  }

  /**
   * Every node of the kinds the name-substring index holds, read in
   * idx_nodes_kind order (kind, file_path, start_line, id): the order its
   * results break length ties by.
   */
  private readNameSubstringIndex(): { index: NameSubstringIndex; plans: Map<string, ScanOrder | null> } | null {
    const rows = this.db
      .prepare(
        `SELECT rowid AS rowid, kind, name FROM nodes WHERE kind IN (${NAME_SUBSTRING_KINDS.map(() => '?').join(',')})`
        + ' ORDER BY kind, file_path, start_line, id'
      )
      .all(...NAME_SUBSTRING_KINDS) as Array<{ rowid: number; kind: string; name: string }>;
    const index = buildNameSubstringIndex(rows);
    return index ? { index, plans: new Map() } : null;
  }

  /** Whole node rows for `rowids`, in that order; a rowid no longer present is skipped. */
  private getNodeRowsByRowid(rowids: readonly number[]): NodeRow[] {
    if (rowids.length === 0) return [];
    const byRowid = new Map<number, NodeRow>();
    for (let i = 0; i < rowids.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = rowids.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const rows = this.db
        .prepare(`SELECT rowid AS rowid_, nodes.* FROM nodes WHERE rowid IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Array<NodeRow & { rowid_: number }>;
      for (const row of rows) byRowid.set(row.rowid_, row);
    }
    const out: NodeRow[] = [];
    for (const rowid of rowids) {
      const row = byRowid.get(rowid);
      if (row) out.push(row);
    }
    return out;
  }

  // ===========================================================================
  // Edge Operations
  // ===========================================================================

  /** Must run before file replacement/deletion cascades the endpoint edges. */
  hasSynthesizedEdgesTouchingFile(filePath: string): boolean {
    const owned = "CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.synthesizedBy') END IS NOT NULL";
    for (const endpoint of ['source', 'target']) {
      if (this.db.prepare(`SELECT 1 FROM nodes n JOIN edges e ON e.${endpoint} = n.id
        WHERE n.file_path = ? AND ${owned} LIMIT 1`).get(filePath)) return true;
    }
    // Wiring often lives in a third file, with neither endpoint in it.
    return !!this.db.prepare(`SELECT 1 FROM edges e WHERE ${owned}
      AND CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.registeredAt') END >= ?
      AND CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.registeredAt') END < ? LIMIT 1`
    ).get(`${filePath}:`, `${filePath};`);
  }

  wasSynthesisInput(filePath: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM synthesis_inputs WHERE file_path = ?').get(filePath);
  }

  /** Record the files synthesis read; a path the index doesn't hold as a file (a package directory) is not one (#2565). */
  replaceSynthesisInputs(files: string[]): void {
    this.db.transaction(() => {
      this.db.exec('DELETE FROM synthesis_inputs');
      const insert = this.db.prepare('INSERT OR IGNORE INTO synthesis_inputs(file_path) SELECT path FROM files WHERE path = ?');
      for (const file of files) insert.run(file);
    })();
  }

  /**
   * Insert a new edge
   */
  insertEdge(edge: Edge): void {
    if (!this.stmts.insertEdge) {
      this.stmts.insertEdge = this.db.prepare(`
        INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance)
        VALUES (@source, @target, @kind, @metadata, @line, @col, @provenance)
      `);
    }

    this.stmts.insertEdge.run({
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
      metadata: edge.metadata ? JSON.stringify(edge.metadata) : null,
      line: edge.line ?? null,
      col: edge.column ?? null,
      provenance: edge.provenance ?? null,
    });
  }

  /**
   * Insert multiple edges in a transaction
   */
  insertEdges(edges: Edge[]): void {
    if (edges.length === 0) return;

    this.db.transaction(() => {
      const endpointIds = new Set<string>();
      for (const edge of edges) {
        endpointIds.add(edge.source);
        endpointIds.add(edge.target);
      }
      const existingNodeIds = this.getExistingNodeIds([...endpointIds]);

      const rows: unknown[][] = [];
      for (const edge of edges) {
        if (!existingNodeIds.has(edge.source) || !existingNodeIds.has(edge.target)) {
          continue;
        }
        rows.push([
          edge.source,
          edge.target,
          edge.kind,
          edge.metadata ? JSON.stringify(edge.metadata) : null,
          edge.line ?? null,
          edge.column ?? null,
          edge.provenance ?? null,
        ]);
      }
      this.runBatched(
        'insertEdges',
        'INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance) VALUES ',
        '(?,?,?,?,?,?,?)',
        rows
      );
    })();
  }

  /**
   * Delete all edges from a source node
   */
  deleteEdgesBySource(sourceId: string): void {
    if (!this.stmts.deleteEdgesBySource) {
      this.stmts.deleteEdgesBySource = this.db.prepare('DELETE FROM edges WHERE source = ?');
    }
    this.stmts.deleteEdgesBySource.run(sourceId);
  }

  /**
   * {@link getOutgoingEdges} for a walk that keeps only neighbours of
   * `nodeKinds`: the same edges in the same order, without those that lead to
   * a node of another kind when the node has more than
   * {@link WIDE_NODE_EDGES} of them.
   *
   * An id that begins with a kind's name is a node of that kind (`field:9f3a…`,
   * generateNodeId), and the edges of one source are indexed by target
   * (idx_edges_identity). So the edges to the kinds NOT asked for are a few
   * stretches of that index, and those are what is left unread. A declaration
   * with ten thousand members of a kind the walk was not asked for (the
   * documented fields of a settings object, #3408; the properties of a
   * generated model) cost 7 ms to read and as much again to turn into edges,
   * for a walk that kept none of them.
   *
   * Everything else is read, whatever its id begins with. A bridge makes ids
   * of its own (`expo-module:…`, `rn-export:…`, `fabric-prop:…`): they begin
   * with no kind's name and say nothing of the node's kind, which the caller
   * learns when it reads the node. Reading only the stretches of the kinds
   * asked for, as this first did, left those out: a function that called 285
   * methods of an Expo module walked to none of them.
   *
   * Below the bound the plain query is quicker than some twenty stretches of
   * an index, and nearly every node is below it.
   */
  getOutgoingEdgesToKinds(sourceId: string, kinds: EdgeKind[] | undefined, nodeKinds: readonly NodeKind[]): Edge[] {
    if (nodeKinds.length === 0) return this.getOutgoingEdges(sourceId, kinds);
    if (!this.stmts.hasEdgesPastBound) {
      this.stmts.hasEdgesPastBound = this.db.prepare(`SELECT 1 AS wide FROM edges WHERE source = ? LIMIT 1 OFFSET ${WIDE_NODE_EDGES}`);
    }
    if (this.stmts.hasEdgesPastBound.get(sourceId) === undefined) return this.getOutgoingEdges(sourceId, kinds);

    let sql = 'SELECT * FROM edges WHERE source = ?';
    const params: string[] = [sourceId];
    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }
    // The stretches of the kinds not asked for, in the order the index holds
    // them. `;` is the character after `:`, so a stretch is the ids that begin
    // `kind:`, and what is read is what lies before, between and after them.
    const skipped = NODE_KINDS.filter((kind) => !nodeKinds.includes(kind)).map((kind) => `${kind}:`).sort();
    if (skipped.length === 0) return this.getOutgoingEdges(sourceId, kinds);
    // Each written as a stretch with both its ends, the first from the empty
    // string and the last to the highest character there is: with an end left
    // open SQLite reads every edge of the source and tests each (2.3 ms for
    // ten thousand), and with both it seeks each stretch (0.005 ms).
    const read: string[] = [];
    let from = '';
    for (const stretch of skipped) {
      read.push('(target >= ? AND target < ?)');
      params.push(from, stretch);
      from = `${stretch.slice(0, -1)};`;
    }
    read.push('(target >= ? AND target < ?)');
    params.push(from, LAST_ID);
    sql += ` AND (${read.join(' OR ')})`;
    sql += ' ORDER BY kind, target, line, col';
    const rows = this.edgeKindStmt(sql).all(...params) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /**
   * Get outgoing edges from a node. Preserve the source/kind index order
   * (calls before imports/references), then break ties deterministically.
   */
  getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string, limit?: number): Edge[] {
    if ((kinds && kinds.length > 0) || provenance || limit !== undefined) {
      let sql = 'SELECT * FROM edges WHERE source = ?';
      const params: (string | number)[] = [sourceId];

      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }

      if (provenance) {
        sql += ' AND provenance = ?';
        params.push(provenance);
      }

      sql += ' ORDER BY kind, target, line, col';
      if (limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(Math.max(0, Math.floor(limit)));
      }
      const rows = this.edgeKindStmt(sql).all(...params) as EdgeRow[];
      return rows.map(rowToEdge);
    }

    if (!this.stmts.getEdgesBySource) {
      this.stmts.getEdgesBySource = this.db.prepare('SELECT * FROM edges WHERE source = ? ORDER BY kind, target, line, col');
    }
    const rows = this.stmts.getEdgesBySource.all(sourceId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /**
   * Incoming edges to a node except `contains`: the edges that make their
   * source depend on the target, in {@link getIncomingEdges} order.
   *
   * Impact traversal runs this once per visited node, so it stays one index
   * search with no LIMIT. A kind list searches the index once per kind, and a
   * LIMIT under this ORDER BY made each read markedly slower (#3248).
   */
  getIncomingEdgesExceptContains(targetId: string): Edge[] {
    if (!this.stmts.getDependentEdgesByTarget) {
      this.stmts.getDependentEdgesByTarget = this.db.prepare(
        "SELECT * FROM edges WHERE target = ? AND kind != 'contains' ORDER BY kind, source, line, col"
      );
    }
    const rows = this.stmts.getDependentEdgesByTarget.all(targetId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /**
   * Get incoming edges to a node. Kind must precede opaque source IDs:
   * file IDs sort before function IDs, so source-first ordering lets imports
   * displace actual calls in capped caller lists. Keep deterministic ties
   * without changing the target/kind index's established kind precedence.
   */
  getIncomingEdges(targetId: string, kinds?: EdgeKind[], limit?: number): Edge[] {
    if ((kinds && kinds.length > 0) || limit !== undefined) {
      let sql = 'SELECT * FROM edges WHERE target = ?';
      const params: (string | number)[] = [targetId];
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }
      sql += ' ORDER BY kind, source, line, col';
      if (limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(Math.max(0, Math.floor(limit)));
      }
      const rows = this.edgeKindStmt(sql).all(...params) as EdgeRow[];
      return rows.map(rowToEdge);
    }

    if (!this.stmts.getEdgesByTarget) {
      this.stmts.getEdgesByTarget = this.db.prepare('SELECT * FROM edges WHERE target = ? ORDER BY kind, source, line, col');
    }
    const rows = this.stmts.getEdgesByTarget.all(targetId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /**
   * Outgoing edges for MANY source nodes in one query.
   *
   * The batch form of {@link getOutgoingEdges}. Building a nested outline needs
   * the `contains` edges of every container in a file at once; doing that one
   * source at a time is a query per symbol on files that have hundreds.
   */
  getOutgoingEdgesFrom(sourceIds: readonly string[], kinds?: EdgeKind[]): Edge[] {
    if (sourceIds.length === 0) return [];
    const unique = [...new Set(sourceIds)];
    const out: Edge[] = [];
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      let sql = `SELECT * FROM edges WHERE source IN (${placeholders})`;
      const params: string[] = [...chunk];
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }
      const rows = this.db.prepare(sql).all(...params) as EdgeRow[];
      for (const row of rows) out.push(rowToEdge(row));
    }
    return out;
  }

  /**
   * Fan-in (total incoming edge count) for MANY nodes in one query.
   *
   * The per-node alternative — `getIncomingEdges(id).length` — is an indexed
   * lookup each, but a symbol screen rendering a couple of hundred callees
   * would issue a couple of hundred of them. Ids with no incoming edges are
   * absent from the map rather than present as 0, so callers can tell "no
   * edges" from "not asked about".
   */
  countIncomingEdges(ids: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (ids.length === 0) return out;
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          // A test's request onto a route (tier-synthesizer's `test-request`)
          // is not a production caller: forty tests hitting one endpoint must
          // not make it a hub the Steps walk refuses to enter.
          `SELECT target, COUNT(*) AS count FROM edges WHERE target IN (${placeholders})
             AND (metadata IS NULL OR metadata NOT LIKE '%"synthesizedBy":"test-request"%') GROUP BY target`
        )
        .all(...chunk) as Array<{ target: string; count: number }>;
      for (const row of rows) out.set(row.target, row.count);
    }
    return out;
  }

  /**
   * Incoming edges for MANY target nodes in one query — the mirror of
   * {@link getOutgoingEdgesFrom}. Needed wherever a whole file's inbound edges
   * are wanted at once ("which files import anything in this one?").
   */
  getIncomingEdgesTo(targetIds: readonly string[], kinds?: EdgeKind[]): Edge[] {
    if (targetIds.length === 0) return [];
    const unique = [...new Set(targetIds)];
    const out: Edge[] = [];
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      let sql = `SELECT * FROM edges WHERE target IN (${placeholders})`;
      const params: string[] = [...chunk];
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }
      const rows = this.db.prepare(sql).all(...params) as EdgeRow[];
      for (const row of rows) out.push(rowToEdge(row));
    }
    return out;
  }

  /**
   * Fan-out (total outgoing edge count) for MANY nodes in one query — the
   * mirror of {@link countIncomingEdges}. Ids with no outgoing edges are absent
   * from the map rather than present as 0.
   */
  countOutgoingEdges(ids: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (ids.length === 0) return out;
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT source, COUNT(*) AS count FROM edges WHERE source IN (${placeholders}) GROUP BY source`
        )
        .all(...chunk) as Array<{ source: string; count: number }>;
      for (const row of rows) out.set(row.source, row.count);
    }
    return out;
  }

  /**
   * Symbols nothing in the index points at — the candidate set behind the dead
   * code list (`src/graph/dead-code.ts`).
   *
   * "Points at" is every edge kind EXCEPT `contains`: a class containing a
   * method is structure, not use, and counting it would make every member look
   * reached by its own container. A self-edge is excluded for the same reason
   * a recursive function is not its own caller.
   *
   * One scan, one index probe per candidate. `NOT EXISTS` over
   * `idx_edges_target_kind` is what keeps it that way — the alternative
   * (`LEFT JOIN edges … GROUP BY`) builds a row per edge for the whole table
   * before discarding all but the empty groups. Ordered by position so the
   * answer is stable across runs and groups by file without a second sort.
   *
   * The result is deliberately NOT called dead code: an unreferenced symbol is
   * a symbol with no STATIC reference, and the caller applies the exclusions
   * (tests, generated files, overrides, unresolved names) that turn the
   * candidate set into a claim worth making.
   */
  getUnreferencedNodes(
    kinds: readonly string[],
    limit: number
  ): Array<{ node: Node; generated: boolean }> {
    if (kinds.length === 0 || limit <= 0) return [];
    const placeholders = kinds.map(() => '?').join(',');
    // Before schema v9 no file carries the flag, as its migration's default
    // leaves them (#2913).
    const generated = this.hasSchema('files', 'generated') ? 'COALESCE(f.generated, 0)' : '0';
    const rows = this.db
      .prepare(
        `SELECT n.*, ${generated} AS file_generated
           FROM nodes n
           LEFT JOIN files f ON f.path = n.file_path
          WHERE n.kind IN (${placeholders})
            AND NOT EXISTS (
                  SELECT 1 FROM edges e
                   WHERE e.target = n.id
                     AND e.kind != 'contains'
                     AND e.source != n.id
                )
       ORDER BY n.file_path, n.start_line, n.name
          LIMIT ?`
      )
      .all(...kinds, limit) as Array<NodeRow & { file_generated: number }>;
    return rows.map((row) => ({ node: rowToNode(row), generated: row.file_generated === 1 }));
  }

  /**
   * Which of `names` the index holds an UNRESOLVED reference to.
   *
   * The point is honesty about our own blind spots. A `failed` row in
   * `unresolved_refs` records that some file referenced a name and the resolver
   * could not decide what it meant — so a symbol with that name cannot be
   * called unreferenced, whatever the edge table says. It is deliberately
   * matched loosely, on the reference name AND on its tail (`util.greet` →
   * `greet`), because the question being asked is "could this name be the one
   * we failed to follow", and a maybe has to count as a yes. A reference
   * parked under its module (`store.get` → 'module:store') is matched on the
   * tail its name gives.
   *
   * Bounded-lookup like {@link getGeneratedPathsAmong}: the caller holds a
   * candidate list, so this is a chunked probe over `idx_unresolved_name`
   * (and the module-member index), not a scan of the table.
   */
  getUnresolvedNamesAmong(names: Iterable<string>): Set<string> {
    const unique = [...new Set(names)].filter((name) => name.length > 0);
    const found = new Set<string>();
    if (unique.length === 0) return found;
    // Before schema v8 a reference had no tail and was never parked, and the
    // migration leaves every row pending with an empty tail: only the name
    // can match (#2913).
    const parked = this.hasSchema('unresolved_refs', 'status');

    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const byName = `SELECT DISTINCT reference_name AS name FROM unresolved_refs
            WHERE reference_name IN (${placeholders})`;
      const rows = (parked
        ? this.db
          .prepare(
            `${byName}
            UNION
           SELECT DISTINCT name_tail AS name FROM unresolved_refs
            WHERE name_tail IN (${placeholders})
            UNION
           SELECT DISTINCT ${MEMBER_TAIL_SQL} AS name FROM unresolved_refs
            WHERE ${MODULE_PARKED_SQL} AND ${MEMBER_TAIL_SQL} IN (${placeholders})`
          )
          .all(...chunk, ...chunk, ...chunk)
        : this.db.prepare(byName).all(...chunk)) as Array<{ name: string }>;
      for (const row of rows) found.add(row.name);
    }
    return found;
  }

  /**
   * Count unresolved references that could be calls or value/type references
   * to any of `names`, along with how many distinct files hold them (#3867).
   *
   * Mirrors {@link getUnresolvedNamesAmong}: matches exact `reference_name`,
   * failed `name_tail` (`agent.plan` -> `plan`), and failed module-parked
   * member tails (`store.plan` parked under `module:store`), deduplicated by
   * row id. Excludes `imports`, `extends`, `implements`, and `decorates` so
   * unresolved module paths and supertypes do not read as missing callers.
   *
   * When `targetNodeIds` are supplied, rows whose `(from_node_id, line)`
   * already have a caller edge to one of those targets are excluded so
   * post-resolution synthesis passes that leave failed rows behind (such as
   * C++ template instantiation) are never counted twice.
   *
   * Matching is case-sensitive (exact B-tree lookup), and pending dotted
   * references have an empty `name_tail` until resolution marks them failed.
   */
  countUnresolvedCallerRefs(
    names: Iterable<string>,
    targetNodeIds?: Iterable<string>,
  ): { count: number; files: number } {
    const unique = [...new Set(names)].filter((name) => name.length > 0);
    if (unique.length === 0) return { count: 0, files: 0 };

    const targets = targetNodeIds
      ? [...new Set(targetNodeIds)].filter((id) => id.length > 0)
      : [];
    const refKinds = ['calls', 'references', 'instantiates', 'function_ref', 'navigates'] as const;
    const edgeKinds = ['calls', 'references', 'imports', 'instantiates', 'navigates'] as const;
    const refKindPlaceholders = refKinds.map(() => '?').join(',');
    const parked = this.hasSchema('unresolved_refs', 'status');
    const chunkSize = 100;

    // Exclude rows already backed by a caller edge to any of `targets` at the same line.
    const useSqlEdgeFilter = targets.length > 0 && targets.length <= 200;
    const edgeFilterSql = useSqlEdgeFilter
      ? ` AND NOT EXISTS (
            SELECT 1 FROM edges e
             WHERE e.source = u.from_node_id
               AND e.target IN (${targets.map(() => '?').join(',')})
               AND e.kind IN (${edgeKinds.map(() => '?').join(',')})
               AND e.line = u.line
          )`
      : '';
    const edgeFilterParams = useSqlEdgeFilter ? [...targets, ...edgeKinds] : [];

    // Fallback for unusually large target sets (>200 definitions): collect resolved
    // (source, line) pairs once via `idx_edges_target_kind` and filter in JS.
    let resolvedSites: Set<string> | undefined;
    if (targets.length > 200) {
      resolvedSites = new Set<string>();
      const ekPlaceholders = edgeKinds.map(() => '?').join(',');
      for (let i = 0; i < targets.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const tChunk = targets.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const rows = this.db
          .prepare(
            `SELECT source, line FROM edges
              WHERE target IN (${tChunk.map(() => '?').join(',')})
                AND kind IN (${ekPlaceholders})
                AND line IS NOT NULL`
          )
          .all(...tChunk, ...edgeKinds) as Array<{ source: string; line: number }>;
        for (const r of rows) resolvedSites.add(`${r.source}|${r.line}`);
      }
    }

    const buildUnion = (chunk: string[]) => {
      const namePlaceholders = chunk.map(() => '?').join(',');
      const byName = `SELECT u.id, u.from_node_id, u.line, u.file_path FROM unresolved_refs u
        WHERE u.reference_name IN (${namePlaceholders})
          AND u.reference_kind IN (${refKindPlaceholders})${edgeFilterSql}`;
      const sql = parked
        ? `${byName}
          UNION
          SELECT u.id, u.from_node_id, u.line, u.file_path FROM unresolved_refs u
            WHERE u.status = 'failed'
              AND u.name_tail IN (${namePlaceholders})
              AND u.reference_kind IN (${refKindPlaceholders})${edgeFilterSql}
          UNION
          SELECT u.id, u.from_node_id, u.line, u.file_path FROM unresolved_refs u
            WHERE ${MODULE_PARKED_SQL}
              AND ${MEMBER_TAIL_SQL} IN (${namePlaceholders})
              AND u.reference_kind IN (${refKindPlaceholders})${edgeFilterSql}`
        : byName;
      const branchParams = [...chunk, ...refKinds, ...edgeFilterParams];
      const params = parked
        ? [...branchParams, ...branchParams, ...branchParams]
        : branchParams;
      return { sql, params };
    };

    if (unique.length <= chunkSize && !resolvedSites) {
      const { sql, params } = buildUnion(unique);
      const row = this.db
        .prepare(`SELECT COUNT(*) AS count, COUNT(DISTINCT NULLIF(file_path, '')) AS files FROM (${sql})`)
        .get(...params) as { count: number; files: number } | undefined;
      return { count: row?.count ?? 0, files: row?.files ?? 0 };
    }

    const matchedIds = new Set<number>();
    const matchedFiles = new Set<string>();
    for (let i = 0; i < unique.length; i += chunkSize) {
      const { sql, params } = buildUnion(unique.slice(i, i + chunkSize));
      const rows = this.db.prepare(sql).all(...params) as Array<{
        id: number;
        from_node_id: string;
        line: number;
        file_path: string;
      }>;
      for (const row of rows) {
        if (resolvedSites?.has(`${row.from_node_id}|${row.line}`)) continue;
        matchedIds.add(row.id);
        if (row.file_path) matchedFiles.add(row.file_path);
      }
    }
    return { count: matchedIds.size, files: matchedFiles.size };
  }

  /**
   * Which of `nodeIds` extend or implement a type the resolver could not follow.
   * An ancestor outside the index (`React.Component`, `stream.Transform`, a
   * framework interface) leaves no edge, only this `extends` / `implements`
   * row, so it is the one record that such an ancestor exists (#1973).
   * Chunked probe over `idx_unresolved_from_node`.
   */
  getUnresolvedSupertypeSourcesAmong(nodeIds: Iterable<string>): Set<string> {
    return new Set(this.getUnresolvedReferenceNamesFrom(nodeIds, ['extends', 'implements']).keys());
  }

  /**
   * The names each of `nodeIds` holds an unresolved reference of `kinds` to.
   *
   * A reference into code outside the index leaves no edge, only this row: a
   * decorator imported from a framework (`@HostListener`, `@Cron`) or an
   * interface named in an `implements` clause. Pending rows count with failed
   * ones, as in {@link getUnresolvedSupertypeSourcesAmong}. Ids with no such row
   * are absent from the map. Chunked probe over `idx_unresolved_from_node`.
   */
  getUnresolvedReferenceNamesFrom(nodeIds: Iterable<string>, kinds: readonly string[]): Map<string, string[]> {
    const unique = [...new Set(nodeIds)];
    const found = new Map<string, string[]>();
    if (unique.length === 0 || kinds.length === 0) return found;
    const kindPlaceholders = kinds.map(() => '?').join(',');
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT DISTINCT from_node_id AS id, reference_name AS name FROM unresolved_refs
            WHERE from_node_id IN (${placeholders})
              AND reference_kind IN (${kindPlaceholders})`
        )
        .all(...chunk, ...kinds) as Array<{ id: string; name: string }>;
      for (const row of rows) {
        const names = found.get(row.id);
        if (names) names.push(row.name);
        else found.set(row.id, [row.name]);
      }
    }
    return found;
  }

  /**
   * Every node holding an unresolved reference of `kinds` to each of `names` —
   * the mirror of {@link getUnresolvedReferenceNamesFrom}, keyed by the name:
   * for `implements`, every class that names an interface outside the index.
   * Names nothing refers to are absent from the map. Chunked probe over
   * `idx_unresolved_name`.
   */
  getUnresolvedReferenceSourcesNamed(names: Iterable<string>, kinds: readonly string[]): Map<string, Set<string>> {
    const unique = [...new Set(names)].filter((name) => name.length > 0);
    const found = new Map<string, Set<string>>();
    if (unique.length === 0 || kinds.length === 0) return found;
    const kindPlaceholders = kinds.map(() => '?').join(',');
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT DISTINCT reference_name AS name, from_node_id AS id FROM unresolved_refs
            WHERE reference_name IN (${placeholders})
              AND reference_kind IN (${kindPlaceholders})`
        )
        .all(...chunk, ...kinds) as Array<{ name: string; id: string }>;
      for (const row of rows) {
        const ids = found.get(row.name);
        if (ids) ids.add(row.id);
        else found.set(row.name, new Set([row.id]));
      }
    }
    return found;
  }

  /**
   * Which of `names` are carried by MORE THAN ONE symbol, at least one of which
   * something points at.
   *
   * The false positive this exists to kill: `CodeGraph.getTopRouteFile` calls
   * `this.queries.getTopRouteFile()`, and the resolver — which prefers a
   * same-name definition in the call site's own file — attaches that edge to
   * the *calling* method. One of the two ends up with a self-edge and the other
   * with nothing at all, and neither is unreferenced. From the edge table the
   * mis-resolution and a genuinely unused twin are the same picture, so the
   * claim is not made about either.
   *
   * Both halves of the condition are load-bearing. **More than one symbol**:
   * a uniquely-named function that only calls itself is genuinely dead, and
   * excluding every recursive function would gut the list. **Self-edges
   * counted**: the self-edge IS the fingerprint of the mis-resolution above, so
   * it has to count as evidence that this name resolves somewhere.
   *
   * Chunked probe over `idx_nodes_name`, bounded by the caller's candidate list.
   */
  getAmbiguousReferencedNames(names: Iterable<string>): Set<string> {
    const unique = [...new Set(names)].filter((name) => name.length > 0);
    const found = new Set<string>();
    if (unique.length === 0) return found;

    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT name FROM (
             SELECT n.name AS name,
                    EXISTS (
                      SELECT 1 FROM edges e
                       WHERE e.target = n.id AND e.kind != 'contains'
                    ) AS referenced
               FROM nodes n
              WHERE n.name IN (${placeholders})
           )
         GROUP BY name
           HAVING COUNT(*) > 1 AND SUM(referenced) > 0`
        )
        .all(...chunk) as Array<{ name: string }>;
      for (const row of rows) found.add(row.name);
    }
    return found;
  }

  /**
   * Which of the given languages the index records an EXPORT marker for.
   *
   * A self-measurement, and the honest basis for a whole class of exclusion.
   * The dead code report's strongest filter is "exported symbols may be reached
   * from outside this repository" — and that filter silently does nothing for a
   * language whose exports are not recorded, either because the extractor does
   * not record them (Rust `pub`) or because the language has no such concept at
   * all (Python, C, Ruby: the header or the module IS the surface). Rather than
   * carry a table of which is which, ask the index: if nothing in this language
   * is marked exported, the filter did not run, and no claim about outside
   * reachability can be made for it.
   *
   * `idx_nodes_language` covers the grouping; the caller passes the handful of
   * languages its candidates are actually in.
   */
  getLanguagesWithExports(languages: Iterable<string>): Set<string> {
    const unique = [...new Set(languages)].filter((language) => language.length > 0);
    const found = new Set<string>();
    if (unique.length === 0) return found;

    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT language, MAX(is_exported) AS any_exported
             FROM nodes
            WHERE language IN (${placeholders})
         GROUP BY language`
        )
        .all(...chunk) as Array<{ language: string; any_exported: number }>;
      for (const row of rows) if (row.any_exported === 1) found.add(row.language);
    }
    return found;
  }

  /**
   * The nodes with the most DISTINCT dependents, most first.
   *
   * "Distinct" is the difference that matters: a helper called forty times from
   * one function has a fan-in of 40 but exactly one dependent. This counts the
   * second thing — the number a reader means by "N callers" — so the top of
   * this list is the set of symbols a change actually radiates furthest from.
   *
   * `contains` is excluded because it is structure, not dependency: counting it
   * would rank every file and class above the code they hold.
   */
  getTopDependedOn(limit: number): Array<{ nodeId: string; dependents: number }> {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(
        `SELECT target AS nodeId, COUNT(DISTINCT source) AS dependents
           FROM edges
          WHERE kind != 'contains' AND source != target
       GROUP BY target
       ORDER BY dependents DESC
          LIMIT ?`
      )
      .all(limit) as Array<{ nodeId: string; dependents: number }>;
    return rows;
  }

  /**
   * The graph's executable roots — files that RUN something at module level,
   * ranked by how much of the project they set in motion.
   *
   * The engine records a statement at the top level of a file as an edge from
   * the *file* node, so `src/bin/codegraph.ts` calling `program.parse()` at
   * module scope is a `calls` edge out of a `file`. That set is what makes the
   * roots of a dependency graph visible: a library module holds definitions and
   * runs nothing until someone imports it, while a CLI, a worker entry or a
   * build script does its work on the way down the file. `instantiates` counts
   * the same way — `new Server(...)` at module scope is the same act.
   *
   * A call made while initializing a module-level `variable` / `constant` —
   * `const service = new Service()`, `app = FastAPI()` — is attributed to the
   * declared name (#693), not to the file, so the file's own edges alone would
   * miss most of what a real entry point runs. Those names are the file's
   * top-level code too, so `tops` counts them alongside the file node.
   *
   * Ranking multiplies the two things an entry point does: it runs (calls), and
   * it wires the project together (distinct other files its symbols reach). One
   * alone is misleading — a registration table makes hundreds of module-level
   * calls into itself, and a barrel file imports everything and runs nothing.
   * The product puts the file that does both at the top.
   */
  getTopCallingFiles(
    limit: number
  ): Array<{ nodeId: string; filePath: string; calls: number; reaches: number; score: number }> {
    if (limit <= 0) return [];
    return this.db
      .prepare(
        `WITH tops AS (
             SELECT n.id AS file_id, n.id AS src
               FROM nodes n
              WHERE n.kind = 'file'
             UNION ALL
             SELECT c.source AS file_id, c.target AS src
               FROM edges c
               JOIN nodes f ON f.id = c.source
               JOIN nodes v ON v.id = c.target
              WHERE c.kind = 'contains'
                AND f.kind = 'file'
                AND v.kind IN ('variable', 'constant')
         ),
         runs AS (
             SELECT t.file_id AS id, COUNT(*) AS calls
               FROM tops t
               JOIN edges e ON e.source = t.src
              WHERE e.kind IN ('calls', 'instantiates')
           GROUP BY t.file_id
         ),
         cand AS (
             SELECT r.id AS id, n.file_path AS fp, r.calls AS calls
               FROM runs r JOIN nodes n ON n.id = r.id
         ),
         wires AS (
             SELECT sn.file_path AS fp, COUNT(DISTINCT tn.file_path) AS reaches
               FROM edges e
               JOIN nodes sn ON sn.id = e.source
               JOIN nodes tn ON tn.id = e.target
              WHERE e.kind != 'contains'
                AND sn.file_path <> tn.file_path
                AND sn.file_path IN (SELECT fp FROM cand)
           GROUP BY sn.file_path
         )
         SELECT c.id AS nodeId,
                c.fp AS filePath,
                c.calls AS calls,
                COALESCE(w.reaches, 0) AS reaches,
                c.calls * (1 + COALESCE(w.reaches, 0)) AS score
           FROM cand c LEFT JOIN wires w ON w.fp = c.fp
       ORDER BY score DESC, calls DESC, filePath
          LIMIT ?`
      )
      .all(limit) as Array<{
      nodeId: string;
      filePath: string;
      calls: number;
      reaches: number;
      score: number;
    }>;
  }

  /**
   * How many OTHER files depend on each of the given files.
   *
   * Counted through the symbols, not the file nodes: an `imports` edge points
   * at the imported symbol, so a file node almost never receives one and
   * counting edges into it would report every file as depended on by nobody.
   * Same-file edges are excluded, which is what makes zero mean "nothing else
   * in the index reaches into this file" — the honest reading of a root.
   */
  getFileDependentCounts(filePaths: string[]): Array<{ filePath: string; dependents: number }> {
    if (filePaths.length === 0) return [];
    return this.db
      .prepare(
        `SELECT tn.file_path AS filePath, COUNT(DISTINCT sn.file_path) AS dependents
           FROM edges e
           JOIN nodes tn ON tn.id = e.target
           JOIN nodes sn ON sn.id = e.source
          WHERE e.kind != 'contains'
            AND tn.file_path IN (SELECT value FROM json_each(?))
            AND sn.file_path <> tn.file_path
       GROUP BY tn.file_path`
      )
      .all(JSON.stringify(filePaths)) as Array<{ filePath: string; dependents: number }>;
  }

  /**
   * How far each of the given files reaches OUT: distinct other files its
   * symbols touch, and how many references that is.
   *
   * The mirror of {@link getFileDependentCounts}, and the same reasoning about
   * `contains` and same-file edges applies. It is driven from `nodes` rather
   * than from `edges` so the work is proportional to the files asked about —
   * the entry-points endpoint asks it about every test file in the index, and
   * an edge-first plan would scan the whole table to answer a question about a
   * tenth of it.
   */
  getFileReachCounts(filePaths: string[]): Array<{ filePath: string; reaches: number; refs: number }> {
    if (filePaths.length === 0) return [];
    return this.db
      .prepare(
        `SELECT sn.file_path AS filePath,
                COUNT(DISTINCT tn.file_path) AS reaches,
                COUNT(*) AS refs
           FROM nodes sn
           JOIN edges e ON e.source = sn.id
           JOIN nodes tn ON tn.id = e.target
          WHERE sn.file_path IN (SELECT value FROM json_each(?))
            AND e.kind != 'contains'
            AND tn.file_path <> sn.file_path
       GROUP BY sn.file_path`
      )
      .all(JSON.stringify(filePaths)) as Array<{
      filePath: string;
      reaches: number;
      refs: number;
    }>;
  }

  /**
   * The `file` nodes for the given paths, in one query.
   *
   * A file's own node is what makes a file row navigable, and looking it up
   * with {@link getNodesInFile} means materialising every symbol in the file to
   * throw all but one away.
   */
  getFileNodes(filePaths: string[]): Node[] {
    if (filePaths.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM nodes
          WHERE kind = 'file'
            AND file_path IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(filePaths)) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Roll the whole edge table up to module granularity in one pass.
   *
   * The caller decides what a module IS — it hands in a file → module
   * assignment and gets back the cross-module traffic. That split is
   * deliberate: naming modules is a *policy* (top-level directories, a façade
   * file kept separate, a monorepo root) that belongs where the reader lives,
   * while grouping a million edges by it is *mechanics* that must happen in
   * SQLite. Doing the fold in JavaScript instead means materialising every
   * cross-file edge in memory; doing the naming in SQL means a tower of
   * `instr`/`substr` no one can read.
   *
   * The assignment lands in a TEMP table with a primary key, so the join is
   * indexed and the result set is bounded by modules², not by edges. Temp
   * tables live in SQLite's own temp database, so this stays valid against a
   * read-only main.
   *
   * Two result sets, because they need two different groupings over the same
   * join: `links` counts edges per (module, module, kind), and `pairs` names
   * the busiest symbol pairs behind each link (the map's tooltip). `pairs` is
   * ranked and cut inside SQLite — the un-cut grouping is the one thing here
   * that scales with distinct symbol names rather than with modules. Pairs are
   * ranked by `declared` before raw count, so a link's tooltip names the
   * symbols the source actually points at rather than whichever `has`/`get`
   * happened to name-match most often.
   *
   * `declared` is the subset of a link's edges that came from something the
   * source *writes down*: an import, a qualified name, an inheritance clause,
   * or a call through a typed receiver. It exists because bare name matching
   * (`resolvedBy: 'exact-match'`) is what invents cross-module links out of
   * common method names — `run`, `push`, `finish` — and a map that lets those
   * decide the layering puts the storage layer above the CLI.
   */
  aggregateModuleGraph(
    assignments: ReadonlyArray<{ filePath: string; module: string }>,
    options: {
      kinds: readonly EdgeKind[];
      minConfidence: number;
      topPairsPerLink: number;
      pairKinds: readonly EdgeKind[];
    }
  ): {
    links: Array<{
      source: string;
      target: string;
      kind: EdgeKind;
      count: number;
      declared: number;
      uncertain: number;
    }>;
    pairs: Array<{
      source: string;
      target: string;
      from: string;
      to: string;
      count: number;
      declared: number;
    }>;
  } {
    if (assignments.length === 0 || options.kinds.length === 0) return { links: [], pairs: [] };

    const CONFIDENCE = `COALESCE(json_extract(e.metadata, '$.confidence'), 1)`;
    const DECLARED = `(json_extract(e.metadata, '$.resolvedBy') IN ('import', 'qualified-name')
                       OR e.kind IN ('extends', 'implements')
                       OR (json_extract(e.metadata, '$.resolvedBy') = 'instance-method'
                           AND ${CONFIDENCE} >= 0.9))`;

    this.db.exec('DROP TABLE IF EXISTS temp.cg_module_map');
    this.db.exec('CREATE TEMP TABLE cg_module_map (path TEXT PRIMARY KEY, mod TEXT NOT NULL)');
    try {
      const insert = this.db.prepare(
        'INSERT OR REPLACE INTO cg_module_map (path, mod) VALUES (?, ?)'
      );
      this.db.exec('BEGIN');
      try {
        for (const row of assignments) insert.run(row.filePath, row.module);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }

      // ONE pass over the edge table. Grouping by the symbol names as well as
      // the modules costs nothing extra in scan time — the join is what is
      // expensive — and it buys both results from a single scan. Measured on
      // this index inflated to 1.6M edges: 1.66s for this query against 3.0s
      // for the module-level and name-level queries run separately, which is
      // the difference between meeting and missing the map's cold budget on a
      // ten-thousand-file repository.
      const rows = this.db
        .prepare(
          `SELECT ms.mod AS source, mt.mod AS target, e.kind AS kind,
                  sn.name AS "from", tn.name AS "to",
                  SUM(CASE WHEN ${CONFIDENCE} >= ? THEN 1 ELSE 0 END) AS count,
                  SUM(CASE WHEN ${CONFIDENCE} >= ? AND ${DECLARED} THEN 1 ELSE 0 END) AS declared,
                  SUM(CASE WHEN ${CONFIDENCE} <  ? THEN 1 ELSE 0 END) AS uncertain
             FROM edges e
             JOIN nodes sn ON sn.id = e.source
             JOIN nodes tn ON tn.id = e.target
             JOIN cg_module_map ms ON ms.path = sn.file_path
             JOIN cg_module_map mt ON mt.path = tn.file_path
            WHERE e.kind IN (SELECT value FROM json_each(?))
              AND ms.mod <> mt.mod
         GROUP BY ms.mod, mt.mod, e.kind, sn.name, tn.name`
        )
        .all(
          options.minConfidence,
          options.minConfidence,
          options.minConfidence,
          JSON.stringify(options.kinds)
        ) as Array<{
        source: string;
        target: string;
        kind: EdgeKind;
        from: string;
        to: string;
        count: number;
        declared: number;
        uncertain: number;
      }>;

      return foldModuleRows(rows, options);
    } finally {
      this.db.exec('DROP TABLE IF EXISTS temp.cg_module_map');
    }
  }

  /**
   * Every ordered pair of files where one reaches into the other, once each.
   *
   * `contains` is excluded (a file "contains" its own symbols, which is not a
   * dependency), and so are same-file edges and low-confidence name matches.
   */
  getCrossFileDependencyPairs(minConfidence: number): Array<{ source: string; target: string }> {
    return this.db
      .prepare(
        `SELECT DISTINCT sn.file_path AS source, tn.file_path AS target
           FROM edges e
           JOIN nodes sn ON sn.id = e.source
           JOIN nodes tn ON tn.id = e.target
          WHERE e.kind <> 'contains'
            AND sn.file_path <> tn.file_path
            AND COALESCE(json_extract(e.metadata, '$.confidence'), 1) >= ?`
      )
      .all(minConfidence) as Array<{ source: string; target: string }>;
  }

  /**
   * Every ordered pair of files where one imports the other, once each: the
   * graph circular imports are read from. See `src/graph/file-cycles.ts`.
   *
   * Only `imports` edges, which the import resolver made from a statement in
   * the file. Every other cross-file edge says something ran or was mentioned
   * there, and a loop of those is not a circular import: an interface's call
   * fans out to a test's fake that implements it, two pages link to each other,
   * and the files of one Go package call each other freely.
   */
  getFileImportPairs(): Array<{ source: string; target: string }> {
    return this.db
      .prepare(
        `SELECT DISTINCT sn.file_path AS source, tn.file_path AS target
           FROM edges e
           JOIN nodes sn ON sn.id = e.source
           JOIN nodes tn ON tn.id = e.target
          WHERE e.kind = 'imports'
            AND sn.file_path <> tn.file_path`
      )
      .all() as Array<{ source: string; target: string }>;
  }

  /**
   * Every unresolved reference recorded in one FILE, ordered by line.
   *
   * The per-symbol form above answers "what does this body reach that the
   * index does not hold". A whole-file reader asks the same question of every
   * line at once, and asking it one symbol at a time is a query per symbol —
   * 153 of them on this repo's largest file. `unresolved_refs.file_path` is
   * indexed, so this is one lookup whatever the file holds.
   *
   * `limit` bounds the answer rather than the work: the caller draws a marker
   * per row, and a generated file with fifty thousand of them would ship
   * megabytes to say something a count already says. Rows come back in line
   * order, so a cap trims the END of the file, which is at least legible.
   */
  getUnresolvedReferencesInFile(filePath: string, limit = 5000): UnresolvedReference[] {
    if (!this.stmts.getUnresolvedInFile) {
      this.stmts.getUnresolvedInFile = this.db.prepare(
        'SELECT * FROM unresolved_refs WHERE file_path = ? ORDER BY line, col LIMIT ?'
      );
    }
    const rows = this.stmts.getUnresolvedInFile.all(filePath, limit) as UnresolvedRefRow[];
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * The references named `tail` that the resolver gave up on — `h.ServeHTTP(…)`
   * through an interface, `x.update()` on a receiver it could not type — at most
   * `limit` of them in file and line order, and how many there are in all.
   * Excludes `kinds` (a failed import of a same-named package export is someone
   * else's symbol). One probe of `idx_unresolved_failed_tail` each.
   */
  getFailedReferencesByTail(
    tail: string,
    excludeKinds: readonly string[],
    limit: number,
  ): { refs: UnresolvedReference[]; total: number } {
    if (!tail) return { refs: [], total: 0 };
    const kindFilter = excludeKinds.length > 0
      ? ` AND reference_kind NOT IN (${excludeKinds.map(() => '?').join(',')})`
      : '';
    const where = `WHERE status = 'failed' AND name_tail = ?${kindFilter}`;
    const total = (this.db
      .prepare(`SELECT COUNT(*) AS n FROM unresolved_refs ${where}`)
      .get(tail, ...excludeKinds) as { n: number }).n;
    if (total === 0 || limit <= 0) return { refs: [], total };
    const rows = this.db
      .prepare(`SELECT * FROM unresolved_refs ${where} ORDER BY file_path, line, col LIMIT ?`)
      .all(tail, ...excludeKinds, limit) as UnresolvedRefRow[];
    return {
      total,
      refs: rows.map((row) => ({
        fromNodeId: row.from_node_id,
        referenceName: row.reference_name,
        referenceKind: row.reference_kind as EdgeKind,
        line: row.line,
        column: row.col,
        filePath: row.file_path,
        language: row.language as Language,
        rowId: row.id,
      })),
    };
  }

  /**
   * The references the resolver gave up on that are written exactly as one of
   * `names` (`binding.Query`), at most `limit`, in file and line order. One
   * probe of `idx_unresolved_name` per chunk.
   */
  getFailedReferencesByNames(names: readonly string[], limit: number): UnresolvedReference[] {
    const unique = [...new Set(names)].filter((n) => n.length > 0);
    if (unique.length === 0 || limit <= 0) return [];
    const rows: UnresolvedRefRow[] = [];
    for (let i = 0; i < unique.length && rows.length < limit; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      rows.push(...this.db
        .prepare(
          `SELECT * FROM unresolved_refs WHERE reference_name IN (${placeholders}) AND status = 'failed'
            ORDER BY file_path, line, col LIMIT ?`
        )
        .all(...chunk, limit - rows.length) as UnresolvedRefRow[]);
    }
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * References recorded against a symbol that never resolved to a node — the
   * calls and type mentions that leave the index (a third-party package, a
   * runtime builtin, a language construct extraction doesn't model).
   *
   * Read-only. It exists so a reader can say "N calls into symbols outside the
   * index" instead of silently showing a callee list shorter than the body's
   * call sites, which reads as "nothing else happens here".
   */
  getUnresolvedReferencesFrom(fromNodeId: string): UnresolvedReference[] {
    if (!this.stmts.getUnresolvedFromNode) {
      this.stmts.getUnresolvedFromNode = this.db.prepare(
        'SELECT * FROM unresolved_refs WHERE from_node_id = ?'
      );
    }
    const rows = this.stmts.getUnresolvedFromNode.all(fromNodeId) as UnresolvedRefRow[];
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * {@link getUnresolvedReferencesFrom} for many nodes at once, limited to
   * `kinds`: a Go type's embeddings of types outside the index, say. Chunked
   * probe over `idx_unresolved_from_node`.
   */
  getUnresolvedReferencesFromNodes(nodeIds: Iterable<string>, kinds: readonly string[]): UnresolvedReference[] {
    const unique = [...new Set(nodeIds)];
    const found: UnresolvedReference[] = [];
    if (unique.length === 0 || kinds.length === 0) return found;
    const kindPlaceholders = kinds.map(() => '?').join(',');
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT * FROM unresolved_refs
            WHERE from_node_id IN (${placeholders})
              AND reference_kind IN (${kindPlaceholders})`
        )
        .all(...chunk, ...kinds) as UnresolvedRefRow[];
      for (const row of rows) {
        found.push({
          fromNodeId: row.from_node_id,
          referenceName: row.reference_name,
          referenceKind: row.reference_kind as EdgeKind,
          line: row.line,
          column: row.col,
          filePath: row.file_path,
          language: row.language as Language,
          rowId: row.id,
        });
      }
    }
    return found;
  }

  /**
   * Find all edges where both source and target are in the given node set.
   * Useful for recovering inter-node connectivity after BFS.
   */
  findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Edge[] {
    if (nodeIds.length === 0) return [];

    const idsJson = JSON.stringify(nodeIds);
    let sql = `SELECT * FROM edges WHERE source IN (SELECT value FROM json_each(?)) AND target IN (SELECT value FROM json_each(?))`;
    const params: string[] = [idsJson, idsJson];

    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    const rows = this.db.prepare(sql).all(...params) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /**
   * Distinct file paths that DEPEND ON `filePath`: every file containing a
   * symbol with a cross-file edge (any kind except `contains`) into a symbol
   * of this file. This is the file-level projection of the symbol dependency
   * graph and the basis for blast-radius / `affected` test selection.
   *
   * It deliberately does NOT restrict to `imports` edges. In this graph an
   * `imports` edge connects a file to its own local import declarations
   * (it is always same-file), so an imports-only lookup returns zero
   * cross-file dependents for every file. The real cross-file dependency
   * signal is the resolved call/reference graph — calls, references,
   * instantiates, extends, implements, overrides, type_of, returns,
   * decorates — exactly what {@link GraphTraverser.getImpactRadius} traverses.
   * `contains` is excluded: a parent containing a symbol does not *depend* on
   * it. One indexed query (idx_nodes_file_path + idx_edges_target_kind).
   *
   * `skipTiers` leaves out the edges the tier pass links across a process
   * boundary (their metadata carries `tier`): a client's HTTP call onto its
   * server's route, a queue job onto its consumer, an event onto its handler.
   * Test selection wants that: a frontend's tests mock the backend they call,
   * so a backend change doesn't affect them (#3320).
   */
  getDependentFilePaths(filePath: string, opts: { skipTiers?: boolean } = {}): string[] {
    const sql = `SELECT DISTINCT src.file_path AS fp
      FROM edges e
      JOIN nodes tgt ON tgt.id = e.target
      JOIN nodes src ON src.id = e.source
      WHERE tgt.file_path = ?
        AND e.kind != 'contains'
        AND src.file_path != ?${opts.skipTiers ? `
        AND (e.metadata IS NULL OR json_extract(e.metadata, '$.tier') IS NULL)` : ''}`;
    const rows = this.db.prepare(sql).all(filePath, filePath) as Array<{ fp: string }>;
    return rows.map((r) => r.fp);
  }

  /**
   * Distinct file paths that `filePath` DEPENDS ON — the inverse of
   * {@link getDependentFilePaths}: every file containing a symbol that a
   * symbol of this file has a cross-file edge into. Same edge-kind rules
   * (all kinds except `contains`); same reason imports-only is insufficient.
   */
  getDependencyFilePaths(filePath: string): string[] {
    const sql = `SELECT DISTINCT tgt.file_path AS fp
      FROM edges e
      JOIN nodes src ON src.id = e.source
      JOIN nodes tgt ON tgt.id = e.target
      WHERE src.file_path = ?
        AND e.kind != 'contains'
        AND tgt.file_path != ?`;
    const rows = this.db.prepare(sql).all(filePath, filePath) as Array<{ fp: string }>;
    return rows.map((r) => r.fp);
  }

  /**
   * Cross-file edges whose TARGET is a node in `filePath` and whose SOURCE is a
   * node in a *different* file, paired with the target node's (name, kind).
   * Node IDs are `sha256(filePath:kind:name:line)`, so any line shift in the
   * callee file changes target IDs and a naive re-insert by old ID silently
   * drops them; `storeExtractionResult` instead follows each old target to the
   * re-indexed node that replaces it (see {@link getNodeIdentitiesByFile}) to
   * preserve incoming edges across a file re-index (issue #899). Same
   * edge-kind rules as {@link getDependentFilePaths}: all kinds except
   * `contains`.
   */
  getCrossFileIncomingEdgesWithTarget(
    filePath: string
  ): Array<Edge & { edgeId: number; targetName: string; targetKind: NodeKind; sourceFilePath: string; sourceLanguage: Language }> {
    const sql = `SELECT e.*, tgt.name AS target_name, tgt.kind AS target_kind,
        src.file_path AS source_file_path, src.language AS source_language
      FROM edges e
      JOIN nodes tgt ON tgt.id = e.target
      JOIN nodes src ON src.id = e.source
      WHERE tgt.file_path = ?
        AND e.kind != 'contains'
        AND src.file_path != ?`;
    const rows = this.db.prepare(sql).all(filePath, filePath) as Array<
      EdgeRow & { target_name: string; target_kind: NodeKind; source_file_path: string; source_language: Language }
    >;
    return rows.map(row => ({
      ...rowToEdge(row),
      edgeId: row.id,
      targetName: row.target_name,
      targetKind: row.target_kind,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
    }));
  }

  /**
   * Resolution edges out of the nodes of `filePath` whose reference was
   * written through one of `names` (see {@link THROUGH_NAMES}), with the source
   * file and language a resurrection needs and the file of each target.
   * Synthesized (`provenance='heuristic'`) and `contains` edges are left out.
   */
  getResolutionEdgesThrough(
    filePath: string,
    names: readonly string[]
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language; targetFilePath: string }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT e.*, src.file_path AS source_file_path, src.language AS source_language, tgt.file_path AS target_file_path,
                  CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.refName') END AS ref_name
             FROM nodes src
             JOIN edges e ON e.source = src.id
             JOIN nodes tgt ON tgt.id = e.target
            WHERE src.file_path = ?
              AND e.kind != 'contains'
              AND (e.provenance IS NULL OR e.provenance != 'heuristic')
         ) WHERE ${THROUGH_NAMES('ref_name')}`
      )
      .all(filePath, JSON.stringify(names), JSON.stringify(names)) as Array<
        EdgeRow & { source_file_path: string; source_language: Language; target_file_path: string }
      >;
    return rows.map((row) => ({
      ...rowToEdge(row),
      edgeId: row.id,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
      targetFilePath: row.target_file_path,
    }));
  }

  /**
   * The import bindings of `filePaths` that resolved some other way than
   * through their import — `imports` edges out of each file's node named for
   * the binding, whose `resolvedBy` is a name match or a framework's — with
   * the source file and language a resurrection needs and the file of each
   * target. Synthesized edges are left out. The binding edges of a file are
   * an indexed range (idx_edges_source_kind); few of them resolve by name.
   */
  getImportBindingsResolvedElsewhere(
    filePaths: readonly string[]
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language; targetFilePath: string }> {
    const out: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language; targetFilePath: string }> = [];
    const unique = [...new Set(filePaths)].map((filePath) => `file:${filePath}`);
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language, tgt.file_path AS target_file_path
             FROM edges e
             JOIN nodes src ON src.id = e.source
             JOIN nodes tgt ON tgt.id = e.target
            WHERE e.source IN (${placeholders})
              AND e.kind = 'imports'
              AND (e.provenance IS NULL OR e.provenance != 'heuristic')
              AND json_valid(e.metadata)
              AND json_extract(e.metadata, '$.resolvedBy') != 'import'`
        )
        .all(...chunk) as Array<EdgeRow & { source_file_path: string; source_language: Language; target_file_path: string }>;
      for (const row of rows) {
        out.push({
          ...rowToEdge(row),
          edgeId: row.id,
          sourceFilePath: row.source_file_path,
          sourceLanguage: row.source_language,
          targetFilePath: row.target_file_path,
        });
      }
    }
    return out;
  }

  /**
   * The resolution edges into `targetIds` — every edge into one of them but
   * `contains` and synthesized (`provenance='heuristic'`) ones — with the
   * source file and language a resurrection needs and the file of each target.
   */
  getResolutionEdgesInto(
    targetIds: readonly string[]
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language; targetFilePath: string }> {
    const out: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language; targetFilePath: string }> = [];
    const unique = [...new Set(targetIds)];
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language, tgt.file_path AS target_file_path
             FROM edges e
             JOIN nodes src ON src.id = e.source
             JOIN nodes tgt ON tgt.id = e.target
            WHERE e.target IN (${placeholders})
              AND e.kind != 'contains'
              AND (e.provenance IS NULL OR e.provenance != 'heuristic')`
        )
        .all(...chunk) as Array<EdgeRow & { source_file_path: string; source_language: Language; target_file_path: string }>;
      for (const row of rows) {
        out.push({
          ...rowToEdge(row),
          edgeId: row.id,
          sourceFilePath: row.source_file_path,
          sourceLanguage: row.source_language,
          targetFilePath: row.target_file_path,
        });
      }
    }
    return out;
  }

  /**
   * The row ids of the failed references of `filePath` that import one of
   * `modules` or are written through one of `names` (see {@link THROUGH_NAMES}).
   */
  getFailedReferencesThrough(filePath: string, modules: readonly string[], names: readonly string[]): number[] {
    return (this.db
      .prepare(
        `SELECT id FROM unresolved_refs
          WHERE file_path = ? AND status = 'failed'
            AND ((reference_kind = 'imports' AND reference_name IN (SELECT value FROM json_each(?)))
                 OR ${THROUGH_NAMES('reference_name')})`
      )
      .all(filePath, JSON.stringify(modules), JSON.stringify(names), JSON.stringify(names)) as Array<{ id: number }>)
      .map((row) => row.id);
  }

  /** The targets, in other files, of the non-synthesized `imports` edges out of the nodes of `filePath`. */
  getImportTargetsFromFile(filePath: string): string[] {
    return (this.db
      .prepare(
        `SELECT DISTINCT e.target AS target
           FROM nodes src
           JOIN edges e ON e.source = src.id
           JOIN nodes tgt ON tgt.id = e.target
          WHERE src.file_path = ?
            AND e.kind = 'imports'
            AND (e.provenance IS NULL OR e.provenance != 'heuristic')
            AND tgt.file_path != ?`
      )
      .all(filePath, filePath) as Array<{ target: string }>)
      .map((row) => row.target);
  }

  /**
   * The `imports` edges into the node `targetId` from files other than
   * `exceptFile`: each importing file, its language, and the module specifier
   * it wrote (the edge's `refName`; null when it carries none).
   */
  getImportsInto(
    targetId: string,
    exceptFile: string
  ): Array<{ filePath: string; language: Language; refName: string | null }> {
    return (this.db
      .prepare(
        `SELECT src.file_path AS file_path, src.language AS language,
                CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.refName') END AS ref_name
           FROM edges e
           JOIN nodes src ON src.id = e.source
          WHERE e.target = ? AND e.kind = 'imports' AND src.file_path != ?`
      )
      .all(targetId, exceptFile) as Array<{ file_path: string; language: Language; ref_name: unknown }>)
      .map((row) => ({
        filePath: row.file_path,
        language: row.language,
        refName: typeof row.ref_name === 'string' ? row.ref_name : null,
      }));
  }

  /**
   * The module edges (`imports` edges into a file node) into any file under
   * the folder `dir` (projectRoot-relative, no trailing slash), with the
   * source file and language a resurrection needs: where an import of a
   * package by its name can land, whichever file of the package its manifest
   * or the folder's index makes the entry.
   */
  getModuleImportsUnder(
    dir: string
  ): Array<Edge & { edgeId: number; targetFilePath: string; sourceFilePath: string; sourceLanguage: Language }> {
    // `dir/` up to `dir0` ('0' is the byte after '/').
    const rows = this.db
      .prepare(
        `SELECT e.*, tgt.file_path AS target_file_path, src.file_path AS source_file_path, src.language AS source_language
           FROM nodes tgt
           JOIN edges e ON e.target = tgt.id AND e.kind = 'imports'
           JOIN nodes src ON src.id = e.source
          WHERE tgt.kind = 'file' AND tgt.file_path >= ? AND tgt.file_path < ?`
      )
      .all(`${dir}/`, `${dir}0`) as Array<
        EdgeRow & { target_file_path: string; source_file_path: string; source_language: Language }
      >;
    return rows.map((row) => ({
      ...rowToEdge(row),
      edgeId: row.id,
      targetFilePath: row.target_file_path,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
    }));
  }

  /**
   * The module edges (`imports` edges into a file node) into declaration
   * files, with the source file and language a resurrection needs: where an
   * import of a package lands while a `declare module` of it is all there is.
   */
  getModuleImportsIntoDeclarationFiles(): Array<Edge & { edgeId: number; targetFilePath: string; sourceFilePath: string; sourceLanguage: Language }> {
    const rows = this.db
      .prepare(
        `SELECT e.*, tgt.file_path AS target_file_path, src.file_path AS source_file_path, src.language AS source_language
           FROM nodes tgt
           JOIN edges e ON e.target = tgt.id AND e.kind = 'imports'
           JOIN nodes src ON src.id = e.source
          WHERE tgt.kind = 'file'
            AND (tgt.file_path LIKE '%.d.ts' OR tgt.file_path LIKE '%.d.mts' OR tgt.file_path LIKE '%.d.cts')`
      )
      .all() as Array<EdgeRow & { target_file_path: string; source_file_path: string; source_language: Language }>;
    return rows.map((row) => ({
      ...rowToEdge(row),
      edgeId: row.id,
      targetFilePath: row.target_file_path,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
    }));
  }

  /**
   * The module edges (`imports` edges into a file node) into the files an
   * import of `dir/name` can find instead of a file added there: `dir/name.*`
   * under another extension, and the folder's own entry, `dir/name/index.*`
   * or `dir/name/__init__.py`. With the source file and language a
   * resurrection needs.
   */
  getModuleImportsNamed(
    dir: string,
    name: string
  ): Array<Edge & { edgeId: number; targetFilePath: string; sourceFilePath: string; sourceLanguage: Language }> {
    const base = dir ? `${dir}/${name}` : name;
    // `x.` up to `x/` and `x/index.` up to `x/index/` ('/' is the byte after '.').
    const rows = this.db
      .prepare(
        `SELECT e.*, tgt.file_path AS target_file_path, src.file_path AS source_file_path, src.language AS source_language
           FROM nodes tgt
           JOIN edges e ON e.target = tgt.id AND e.kind = 'imports'
           JOIN nodes src ON src.id = e.source
          WHERE tgt.kind = 'file'
            AND ((tgt.file_path >= ? AND tgt.file_path < ?) OR (tgt.file_path >= ? AND tgt.file_path < ?) OR tgt.file_path = ?)`
      )
      .all(`${base}.`, `${base}/`, `${base}/index.`, `${base}/index/`, `${base}/__init__.py`) as Array<
        EdgeRow & { target_file_path: string; source_file_path: string; source_language: Language }
      >;
    return rows
      // Not a deeper path that only shares the prefix (`dir/name.d/x.ts`).
      .filter((row) => {
        const file = row.target_file_path;
        if (file === `${base}/__init__.py`) return true;
        const index = `${base}/index.`;
        return !(file.startsWith(index) ? file.slice(index.length) : file.slice(base.length + 1)).includes('/');
      })
      .map((row) => ({
        ...rowToEdge(row),
        edgeId: row.id,
        targetFilePath: row.target_file_path,
        sourceFilePath: row.source_file_path,
        sourceLanguage: row.source_language,
      }));
  }

  /** The files with a resolution edge into one of `targetIds`. */
  getFilesWithEdgesInto(targetIds: string[]): string[] {
    const files = new Set<string>();
    for (let i = 0; i < targetIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = targetIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT DISTINCT src.file_path AS file_path
             FROM edges e
             JOIN nodes src ON src.id = e.source
            WHERE e.target IN (${placeholders})
              AND e.kind != 'contains'
              AND (e.provenance IS NULL OR e.provenance != 'heuristic')`
        )
        .all(...chunk) as Array<{ file_path: string }>;
      for (const row of rows) files.add(row.file_path);
    }
    return [...files];
  }

  /** The import nodes named one of `names` (an import node is named by the module path it imports). */
  getImportNodesByNames(names: string[]): Array<{ filePath: string; name: string; language: Language }> {
    const out: Array<{ filePath: string; name: string; language: Language }> = [];
    for (let i = 0; i < names.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = names.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT file_path, name, language FROM nodes WHERE name IN (${placeholders}) AND kind = 'import'`)
        .all(...chunk) as Array<{ file_path: string; name: string; language: Language }>;
      for (const row of rows) out.push({ filePath: row.file_path, name: row.name, language: row.language });
    }
    return out;
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  /**
   * Insert or update a file record
   */
  upsertFile(file: FileRecord): void {
    if (!this.stmts.upsertFile) {
      this.stmts.upsertFile = this.db.prepare(`
        INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count, errors, generated)
        VALUES (@path, @contentHash, @language, @size, @modifiedAt, @indexedAt, @nodeCount, @errors, @generated)
        ON CONFLICT(path) DO UPDATE SET
          content_hash = @contentHash,
          language = @language,
          size = @size,
          modified_at = @modifiedAt,
          indexed_at = @indexedAt,
          node_count = @nodeCount,
          errors = @errors,
          generated = @generated
      `);
    }

    this.stmts.upsertFile.run({
      path: file.path,
      contentHash: file.contentHash,
      language: file.language,
      size: file.size,
      modifiedAt: file.modifiedAt,
      indexedAt: file.indexedAt,
      nodeCount: file.nodeCount,
      errors: file.errors ? JSON.stringify(file.errors) : null,
      // The upsert always REWRITES the flag: a file that loses its banner in an
      // edit must lose the flag on the next sync, not keep a stale 1.
      generated: file.generated ? 1 : 0,
    });
  }

  /**
   * Which of `filePaths` the index flagged as tool-generated (schema v9+).
   *
   * Bounded-lookup by design: every consumer already holds a candidate list
   * (a ranked file group, an FTS result page, a batch of the dominant-file
   * ranking, the files that hold a route), so this stays a partial-index
   * probe over those paths — no whole-repo set to materialize, and no cache
   * to invalidate, which means a ranking call can never serve a verdict the
   * last sync already replaced.
   *
   * Returns ONLY the content/index signal; callers union it with
   * {@link isGeneratedFile} so pre-v9 databases (column present, all zeros
   * until a re-index) keep the path-only behavior rather than regressing.
   */
  getGeneratedPathsAmong(filePaths: Iterable<string>): Set<string> {
    const unique = [...new Set(filePaths)];
    const found = new Set<string>();
    if (unique.length === 0) return found;
    // An index from before schema v9 has no flag, which its migration adds
    // as 0 everywhere: the path convention alone decides (#2913).
    if (!this.hasSchema('files', 'generated')) return found;

    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT path FROM files WHERE generated = 1 AND path IN (${placeholders})`)
        .all(...chunk) as Array<{ path: string }>;
      for (const row of rows) found.add(row.path);
    }
    return found;
  }

  /**
   * A reusable `(path) => boolean` over a bounded candidate list, unioning the
   * indexed flag with the path convention. This is the shape every ranking
   * comparator wants: one query up front, then O(1) per comparison.
   */
  generatedPredicateFor(filePaths: Iterable<string>): (filePath: string) => boolean {
    const flagged = this.getGeneratedPathsAmong(filePaths);
    return (filePath: string) => flagged.has(filePath) || isGeneratedFile(filePath);
  }

  /**
   * Which of `filePaths` are AMBIENT DECLARATION files — they declare nothing
   * but types, and nothing in the index depends on them (CG-28). A hand-written
   * ambient `.d.ts` of global shims, a vendored typings file, module
   * augmentation: reachable only by name, structurally attached to nothing.
   *
   * Structural, not extension-based, so a hand-written `types.ts` and a `.d.ts`
   * are judged by the same rule and a `.d.ts` that does declare a class or a
   * const is (correctly) not caught. Four conditions, all required:
   *
   *   1. it declares at least one symbol — an empty or unparsed file is not a
   *      declaration file, it is a file we know nothing about;
   *   2. EVERY declared symbol is a type-level kind (interface / type alias /
   *      enum / namespace). The narrowness is deliberate and measured: a rule
   *      of "no callables" alone flags 1–18% of a repo, including Kotlin sealed
   *      classes, Rust `mod.rs` re-exports and django's locale constant tables —
   *      real source that must not be demoted. This rule flags 0–4%;
   *   3. no symbol in it originates a `calls`/`instantiates` edge — the direct
   *      evidence that nothing here has a body;
   *   4. NOTHING ELSE IN THE INDEX points at it. This is the condition that
   *      separates an ambient shim from a working type module, and it is why
   *      the flag is narrow enough to be safe: `displacement-ts`'s pipeline
   *      `types.ts` passes 1–3 identically but carries 13 inbound imports and
   *      21 references, so the files that answer a query about the pipeline are
   *      typed BY it — it is part of that answer's structure. An ambient
   *      `declare global` shim has zero. Deliberately index-wide rather than
   *      restricted to the candidate list: the file that imports it is usually
   *      not itself a candidate.
   *
   * ### Interface MEMBERS are transparent to all four conditions
   *
   * A `method_signature` / `property_signature` inside an interface enters the
   * graph as a `method` / `property` node (#1638). Read literally that would
   * break every condition here at once: condition 2 sees non-type kinds and
   * stops flagging, and — worse, because it is silent — condition 4 starts
   * seeing inbound `calls` edges the moment a call site through the shim's API
   * finally has a signature to land on. An ambient `.d.ts` would quietly lose
   * its damping precisely BECAUSE the platform API it declares is widely used.
   *
   * So an interface-owned member is treated the way `parameter` already is: it
   * neither qualifies, disqualifies, nor counts as inbound dependency. That is
   * not a new judgement call, it is what keeps the rule measuring what it was
   * measured on — before #1638 these nodes did not exist, so excluding them
   * reproduces the 0–4% flag rate the thresholds above were tuned against. It
   * is also the semantically right answer: a signature with no body is on the
   * same side of the line as the interface that owns it, and a call edge
   * landing on one is still not a file that can answer a flow question.
   *
   * The interface ITSELF is untouched: the `references` edges an importing
   * module aims at `UploadStorage` still disqualify the file under (4), which
   * is what keeps a depended-on `types.ts` out of the flag.
   *
   * Bounded-lookup like {@link getGeneratedPathsAmong}: callers hold a ranked
   * candidate list, so this is a partial-index probe over a handful of paths.
   */
  getAmbientDeclarationPathsAmong(filePaths: Iterable<string>): Set<string> {
    const unique = [...new Set(filePaths)];
    const found = new Set<string>();
    if (unique.length === 0) return found;

    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      // `file`/`import`/`export`/`parameter` are structural bookkeeping, not
      // things the file declares, so they neither qualify nor disqualify.
      const rows = this.db
        .prepare(`
          SELECT n.file_path AS file_path,
                 SUM(CASE WHEN n.kind NOT IN ('file','import','export','parameter')
                           AND NOT ${IS_INTERFACE_MEMBER('n')}
                          THEN 1 ELSE 0 END) AS declared,
                 SUM(CASE WHEN n.kind IN ('interface','type_alias','enum','enum_member','namespace')
                          THEN 1 ELSE 0 END) AS typeDeclared
          FROM nodes n
          WHERE n.file_path IN (${placeholders})
          GROUP BY n.file_path
        `)
        .all(...chunk) as Array<{ file_path: string; declared: number; typeDeclared: number }>;
      let candidates = rows
        .filter((r) => r.declared > 0 && r.declared === r.typeDeclared)
        .map((r) => r.file_path);
      if (candidates.length === 0) continue;

      const disqualify = (sql: string): void => {
        if (candidates.length === 0) return;
        const hit = new Set(
          (this.db
            .prepare(sql.replace('$IN$', candidates.map(() => '?').join(',')))
            .all(...candidates) as Array<{ file_path: string }>).map((r) => r.file_path),
        );
        candidates = candidates.filter((p) => !hit.has(p));
      };
      // (3) originates behaviour — a signature has no body to originate from,
      // so an edge attributed to one is not evidence about this file.
      disqualify(`
        SELECT DISTINCT n.file_path AS file_path
        FROM edges e JOIN nodes n ON n.id = e.source
        WHERE e.kind IN ('calls','instantiates') AND n.file_path IN ($IN$)
          AND NOT ${IS_INTERFACE_MEMBER('n')}
      `);
      // (4) something outside the file depends on it — but a call that lands on
      // an interface's own signature is a use of the API, not a dependency on
      // this file's structure. The edges aimed at the interface still count.
      disqualify(`
        SELECT DISTINCT t.file_path AS file_path
        FROM edges e JOIN nodes t ON t.id = e.target JOIN nodes s ON s.id = e.source
        WHERE t.file_path IN ($IN$) AND s.file_path <> t.file_path
          AND NOT ${IS_INTERFACE_MEMBER('t')}
      `);
      for (const path of candidates) found.add(path);
    }
    return found;
  }

  /**
   * A reusable `(path) => boolean` ambient-declaration test over a bounded
   * candidate list — the shape a ranking comparator wants: one query up front,
   * O(1) per comparison.
   */
  ambientDeclarationPredicateFor(filePaths: Iterable<string>): (filePath: string) => boolean {
    const flagged = this.getAmbientDeclarationPathsAmong(filePaths);
    return (filePath: string) => flagged.has(filePath);
  }

  /** How many indexed files carry the generated flag. Surfaced by `status`. */
  countGeneratedFiles(): number {
    // Before schema v9 no file carries the flag (#2913).
    if (!this.hasSchema('files', 'generated')) return 0;
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM files WHERE generated = 1')
      .get() as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * Delete a file record and its nodes
   */
  deleteFile(filePath: string): void {
    this.db.transaction(() => {
      this.deleteNodesByFile(filePath);
      if (!this.stmts.deleteFile) {
        this.stmts.deleteFile = this.db.prepare('DELETE FROM files WHERE path = ?');
      }
      this.stmts.deleteFile.run(filePath);
    })();
  }

  /**
   * Get a file record by path
   */
  getFileByPath(filePath: string): FileRecord | null {
    if (!this.stmts.getFileByPath) {
      this.stmts.getFileByPath = this.db.prepare('SELECT * FROM files WHERE path = ?');
    }
    const row = this.stmts.getFileByPath.get(filePath) as FileRow | undefined;
    return row ? rowToFileRecord(row) : null;
  }

  /**
   * Compare a selected node's range and the source digest in one SQLite read.
   * Methods on different classes or overloads can share an id and range
   * after a sync. Check the reindex identity fields and distinguish
   * static and instance methods with the same signature.
   * Both lookups use primary keys and bypass the node LRU, which may have
   * cached the selection before another connection synced the file.
   * Null means the source does not match the indexed file.
   */
  isIndexedNodeSourceCurrent(node: Node, contentHash: string): boolean | null {
    if (!this.stmts.isIndexedNodeSourceCurrent) {
      this.stmts.isIndexedNodeSourceCurrent = this.db.prepare(`
        SELECT EXISTS (
          SELECT 1 FROM nodes
          WHERE id = ? AND file_path = files.path AND language = ?
            AND kind = ? AND name = ? AND qualified_name = ? AND signature IS ?
            AND COALESCE(is_static, 0) = ?
            AND start_line = ? AND end_line = ?
            AND start_column = ? AND end_column = ?
        ) AS matches
        FROM files
        WHERE path = ? AND content_hash = ? AND size <= ?
      `);
    }
    const row = this.stmts.isIndexedNodeSourceCurrent.get(
      node.id, node.language, node.kind, node.name, node.qualifiedName, node.signature ?? null, node.isStatic ? 1 : 0,
      node.startLine, node.endLine, node.startColumn, node.endColumn,
      node.filePath, contentHash, MAX_SOURCE_FILE_SIZE_BYTES
    ) as { matches: number } | undefined;
    return row ? row.matches === 1 : null;
  }

  /**
   * Whether any tracked file lives under the project-relative POSIX directory
   * `dir`. A range scan on the `path` primary key — `dir/` up to `dir0` ('0'
   * is the byte after '/') — so it costs one index probe at any repo size.
   */
  hasFilesUnder(dir: string): boolean {
    if (!this.stmts.hasFilesUnder) {
      this.stmts.hasFilesUnder = this.db.prepare('SELECT 1 FROM files WHERE path >= ? AND path < ? LIMIT 1');
    }
    return this.stmts.hasFilesUnder.get(`${dir}/`, `${dir}0`) !== undefined;
  }

  /**
   * Get all tracked files
   */
  getAllFiles(): FileRecord[] {
    if (!this.stmts.getAllFiles) {
      this.stmts.getAllFiles = this.db.prepare('SELECT * FROM files ORDER BY path');
    }
    const rows = this.stmts.getAllFiles.all() as FileRow[];
    return rows.map(rowToFileRecord);
  }

  /**
   * Files stored with no nodes or with recorded extraction errors — the only
   * rows that can be missing their symbols (`CodeGraph.getIndexHealth`). A
   * healthy index returns few or none, so this stays cheap on a large one.
   */
  getFilesWithoutNodesOrWithErrors(): FileRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM files WHERE node_count = 0 OR errors IS NOT NULL ORDER BY path')
      .all() as FileRow[];
    return rows.map(rowToFileRecord);
  }

  /**
   * Most recent index timestamp (ms since epoch) across all tracked files, or
   * null when nothing is indexed yet. One indexed aggregate, no per-row scan. (#329)
   */
  getLastIndexedAt(): number | null {
    const row = this.db
      .prepare('SELECT MAX(indexed_at) AS last FROM files')
      .get() as { last: number | null } | undefined;
    return row?.last ?? null;
  }

  /**
   * The index's revision marker: how far the last sync got, and how many files
   * it left behind — one query, both numbers.
   *
   * This is the cheapest honest answer to "has the index moved since I last
   * looked". `MAX(indexed_at)` alone is not enough: a sync that only DELETES
   * files (a branch checkout that removed a directory) advances nothing, and
   * the graph the viewer is showing has still changed underneath it. The row
   * count catches exactly that case.
   */
  getIndexRevision(): { lastIndexedAt: number | null; fileCount: number } {
    const row = this.db
      .prepare('SELECT MAX(indexed_at) AS last, COUNT(*) AS files FROM files')
      .get() as { last: number | null; files: number } | undefined;
    return { lastIndexedAt: row?.last ?? null, fileCount: row?.files ?? 0 };
  }

  /**
   * Files re-indexed strictly after `since` (ms since epoch), newest first.
   *
   * `total` is the real count; `paths` is capped at `limit`. Used by the
   * viewer's live channel to name what a sync just picked up. A file the same
   * sync DELETED cannot appear here — it has no row left — which is why the
   * caller compares {@link getIndexRevision} as well rather than treating an
   * empty list as "nothing happened".
   */
  getFilesIndexedSince(since: number, limit: number): { paths: string[]; total: number } {
    const count = this.db
      .prepare('SELECT COUNT(*) AS n FROM files WHERE indexed_at > ?')
      .get(since) as { n: number } | undefined;
    const rows = this.db
      .prepare('SELECT path FROM files WHERE indexed_at > ? ORDER BY indexed_at DESC, path LIMIT ?')
      .all(since, Math.max(0, limit)) as Array<{ path: string }>;
    return { paths: rows.map((r) => r.path), total: count?.n ?? rows.length };
  }

  /**
   * Get files that need re-indexing (hash changed)
   */
  getStaleFiles(currentHashes: Map<string, string>): FileRecord[] {
    const files = this.getAllFiles();
    return files.filter((f) => {
      const currentHash = currentHashes.get(f.path);
      return currentHash && currentHash !== f.contentHash;
    });
  }

  // ===========================================================================
  // Unresolved References
  // ===========================================================================

  /**
   * Insert an unresolved reference
   */
  insertUnresolvedRef(ref: UnresolvedReference): void {
    if (!this.stmts.insertUnresolved) {
      this.stmts.insertUnresolved = this.db.prepare(`
        INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language)
        VALUES (@fromNodeId, @referenceName, @referenceKind, @line, @col, @candidates, @filePath, @language)
      `);
    }

    this.stmts.insertUnresolved.run({
      fromNodeId: ref.fromNodeId,
      referenceName: ref.referenceName,
      referenceKind: ref.referenceKind,
      line: ref.line,
      col: ref.column,
      candidates: ref.candidates ? JSON.stringify(ref.candidates) : null,
      filePath: ref.filePath ?? '',
      language: ref.language ?? 'unknown',
    });
  }

  /**
   * Insert multiple unresolved references in a transaction
   */
  insertUnresolvedRefsBatch(refs: UnresolvedReference[]): void {
    if (refs.length === 0) return;
    const insert = this.db.transaction(() => {
      const rows: unknown[][] = [];
      for (const ref of refs) {
        rows.push([
          ref.fromNodeId,
          ref.referenceName,
          ref.referenceKind,
          ref.line,
          ref.column,
          ref.candidates ? JSON.stringify(ref.candidates) : null,
          ref.filePath ?? '',
          ref.language ?? 'unknown',
        ]);
      }
      this.runBatched(
        'insertUnresolvedRefs',
        'INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language) VALUES ',
        '(?,?,?,?,?,?,?,?)',
        rows
      );
    });
    insert();
  }

  /**
   * Delete unresolved references from a node
   */
  deleteUnresolvedByNode(nodeId: string): void {
    if (!this.stmts.deleteUnresolvedByNode) {
      this.stmts.deleteUnresolvedByNode = this.db.prepare(
        'DELETE FROM unresolved_refs WHERE from_node_id = ?'
      );
    }
    this.stmts.deleteUnresolvedByNode.run(nodeId);
  }

  /**
   * Get unresolved references by name (for resolution)
   */
  getUnresolvedByName(name: string): UnresolvedReference[] {
    if (!this.stmts.getUnresolvedByName) {
      this.stmts.getUnresolvedByName = this.db.prepare(
        'SELECT * FROM unresolved_refs WHERE reference_name = ?'
      );
    }
    const rows = this.stmts.getUnresolvedByName.all(name) as UnresolvedRefRow[];
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * Get all unresolved references
   */
  getUnresolvedReferences(): UnresolvedReference[] {
    const rows = this.db.prepare('SELECT * FROM unresolved_refs').all() as UnresolvedRefRow[];
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /** The `#include`s of C and C++ files the graph holds: the file writing each, and the indexed file it names. */
  getCppIncludeEdges(): Array<{ source: string; target: string }> {
    return this.db.prepare(
      `SELECT s.file_path AS source, t.file_path AS target FROM edges e
       JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE e.kind = 'imports' AND s.kind = 'file' AND t.kind = 'file' AND s.language IN ('c', 'cpp')`
    ).all() as Array<{ source: string; target: string }>;
  }

  /**
   * The failed C++ calls and function values with a qualifier outside `std`
   * (`Txn::Put`, `T::T/2`), calls on a variable (`shard.Clear`), and what
   * values are constructed as, which may go through a template parameter
   * (cpp-template-instantiations.ts), of the files named, one at a time: there
   * can be a great many, few of which do. (`+status` walks the table: what is
   * left unresolved is nearly all of it, and the index on status only adds pages.)
   */
  *iterateFailedCppTypeReferences(files: readonly string[]): IterableIterator<UnresolvedReference> {
    const rows = this.db.prepare(
      `SELECT from_node_id, reference_name, reference_kind, line, col, file_path FROM unresolved_refs
       WHERE +status = 'failed' AND language = 'cpp' AND file_path IN (SELECT value FROM json_each(?))
         AND (reference_kind = 'instantiates'
         OR (reference_kind IN ('calls', 'function_ref') AND reference_name GLOB '*::*' AND reference_name NOT GLOB 'std::*')
         OR (reference_kind = 'calls' AND reference_name GLOB '*.*' AND reference_name NOT GLOB '*(*'))`
    ).iterate(JSON.stringify(files)) as IterableIterator<Pick<UnresolvedRefRow, 'from_node_id' | 'reference_name' | 'reference_kind' | 'line' | 'col' | 'file_path'>>;
    for (const row of rows) {
      yield {
        fromNodeId: row.from_node_id,
        referenceName: row.reference_name,
        referenceKind: row.reference_kind as EdgeKind,
        line: row.line,
        column: row.col,
        filePath: row.file_path,
        language: 'cpp',
      };
    }
    // The walk reads the whole table, which would stay in this connection's page
    // cache through the end of synthesis, where an index peaks in memory.
    this.db.exec('PRAGMA shrink_memory');
  }

  /**
   * Get the count of PENDING (never-attempted) references without loading
   * them into memory. Rows marked status='failed' — attempted by a completed
   * pass, no match — are excluded: they are not outstanding work, only retry
   * candidates for the #1240 sweep, so they must not trip the #1187 orphan
   * sweep or the `status` pending-refs warning.
   */
  getUnresolvedReferencesCount(): number {
    if (!this.stmts.getUnresolvedCount) {
      // An index built before schema v8 (1.4.0 and older) has no `status`,
      // and the v8 migration marks every one of its rows pending. A read-only
      // open migrates nothing (`codegraph status`, #2913), so count them all
      // until a writer's open has migrated it.
      if (!this.hasSchema('unresolved_refs', 'status')) {
        return (this.db.prepare('SELECT COUNT(*) as count FROM unresolved_refs').get() as { count: number }).count;
      }
      this.stmts.getUnresolvedCount = this.db.prepare(
        "SELECT COUNT(*) as count FROM unresolved_refs WHERE status = 'pending'"
      );
    }
    const row = this.stmts.getUnresolvedCount.get() as { count: number };
    return row.count;
  }

  /**
   * Get a batch of PENDING unresolved references using LIMIT/OFFSET
   * pagination. Used to process references in bounded memory chunks; failed
   * rows are excluded so the batched drain loop terminates once every row
   * has been attempted.
   */
  getUnresolvedReferencesBatch(offset: number, limit: number): UnresolvedReference[] {
    if (!this.stmts.getUnresolvedBatch) {
      // ORDER BY rowid is load-bearing for the pipelined resolution loop: it
      // prefetches batch k+1 at OFFSET batch_k.length while batch k's rows are
      // still pending, which is only exact under a stable enumeration. (A plain
      // scan and the status index both return rowid order anyway — this pins
      // it.)
      this.stmts.getUnresolvedBatch = this.db.prepare(
        "SELECT * FROM unresolved_refs WHERE status = 'pending' ORDER BY rowid LIMIT ? OFFSET ?"
      );
    }
    const rows = this.stmts.getUnresolvedBatch.all(limit, offset) as UnresolvedRefRow[];
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * Keyset variant of {@link getUnresolvedReferencesBatch} for the batched
   * resolution loop: seek past the last-seen row id instead of OFFSET-walking.
   * OFFSET reads re-scan the accumulated failed-row prefix on every batch —
   * O(failed rows) per read, measured at 54.6s of the kernel-scale batch loop
   * (§7a.2) — while the seek is O(batch) forever. `id` is the rowid alias, so
   * the enumeration order is identical to the OFFSET reader's.
   */
  getUnresolvedReferencesBatchAfter(afterRowId: number, limit: number, prerequisites?: boolean): UnresolvedReference[] {
    // Resolution prerequisites must be committed before dependent calls,
    // even when an interrupted sync queued their rows in a different order
    // from a clean index (#1577). Each phase still seeks by row id in bounded
    // memory; the default preserves the public reader's original enumeration.
    const key = prerequisites === undefined ? 'getUnresolvedBatchAfter'
      : prerequisites ? 'getUnresolvedPrerequisitesAfter' : 'getUnresolvedDependentsAfter';
    if (!this.stmts[key]) {
      const filter = prerequisites === undefined ? ''
        : ` AND reference_kind ${prerequisites ? 'IN' : 'NOT IN'} ('imports', 'extends', 'implements')`;
      this.stmts[key] = this.db.prepare(
        `SELECT * FROM unresolved_refs WHERE status = 'pending' AND id > ?${filter} ORDER BY id LIMIT ?`
      );
    }
    const rows = this.stmts[key]!.all(afterRowId, limit) as UnresolvedRefRow[];
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * Get all tracked file paths (lightweight — no full FileRecord objects)
   */
  getAllFilePaths(): string[] {
    if (!this.stmts.getAllFilePaths) {
      this.stmts.getAllFilePaths = this.db.prepare('SELECT path FROM files ORDER BY path');
    }
    const rows = this.stmts.getAllFilePaths.all() as Array<{ path: string }>;
    return rows.map((r) => r.path);
  }

  getFilePathsByLanguage(language: Language): string[] {
    const rows = this.db.prepare('SELECT path FROM files WHERE language = ?').all(language) as Array<{ path: string }>;
    return rows.map(({ path }) => path);
  }

  /** Plain Liquid emits an import node for each literal section or snippet reference. */
  getLiquidImportingFiles(filePaths: string[]): Set<string> {
    const files = new Set<string>();
    for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const rows = this.db.prepare(
        `WITH paths(file_path) AS (VALUES ${chunk.map(() => '(?)').join(',')})
         SELECT file_path FROM paths
          WHERE EXISTS (SELECT 1 FROM nodes
                         WHERE kind = 'import' AND file_path = paths.file_path AND language = 'liquid')`
      ).all(...chunk) as Array<{ file_path: string }>;
      for (const { file_path } of rows) files.add(file_path);
    }
    return files;
  }

  /**
   * Get all distinct node names (lightweight — just name strings for pre-filtering)
   */
  getAllNodeNames(): string[] {
    if (!this.stmts.getAllNodeNames) {
      this.stmts.getAllNodeNames = this.db.prepare('SELECT DISTINCT name FROM nodes');
    }
    const rows = this.stmts.getAllNodeNames.all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /**
   * The distinct node names, in {@link getAllNodeNames} order, and the same
   * names lowercased and newline-joined: name `i` lowercased is
   * `lowered.slice(starts[i], starts[i + 1] - 1)`. Read once until the
   * database changes (fresh inside a transaction). The fuzzy fallback compares
   * against it, and the LIKE fallback asks it whether any name holds a word.
   */
  private fuzzyNames(): { names: string[]; lowered: string; starts: Int32Array } {
    const read = (): { names: string[]; lowered: string; starts: Int32Array } => {
      const names = this.getAllNodeNames();
      const lowered = names.map((name) => name.toLowerCase());
      const starts = new Int32Array(names.length + 1);
      for (let i = 0; i < lowered.length; i++) starts[i + 1] = starts[i]! + lowered[i]!.length + 1;
      return { names, lowered: lowered.join('\n') + '\n', starts };
    };
    return this.memoizedRead('fuzzyNames', read) ?? read();
  }

  /**
   * The distinct file paths of the nodes, lowercased and newline-joined. Read
   * once until the database changes (fresh inside a transaction), as
   * {@link fuzzyNames} is.
   */
  private loweredNodePaths(): string {
    const read = (): string => {
      const rows = this.db.prepare('SELECT DISTINCT file_path FROM nodes').all() as Array<{ file_path: string }>;
      return rows.map((row) => row.file_path.toLowerCase()).join('\n') + '\n';
    };
    return this.memoizedRead('loweredNodePaths', read) ?? read();
  }

  /**
   * False when no symbol's name passes the `name:` filters, or no symbol's
   * file passes the `path:` ones, so that no symbol can pass both. A value
   * found anywhere in the joined lists counts, so true only means a match
   * may exist.
   */
  private fieldFiltersCanMatch(filters: FieldFilters): boolean {
    if (filters.names.length > 0) {
      const names = this.fuzzyNames().lowered;
      if (!filters.names.some((n) => names.includes(n))) return false;
    }
    if (filters.paths.length > 0) {
      const paths = this.loweredNodePaths();
      if (!filters.paths.some((p) => paths.includes(p))) return false;
    }
    return true;
  }

  /**
   * The runs of ASCII letters and digits in the distinct qualified names,
   * lowercased and newline-joined: where a word LIKE could find in a
   * qualified name has to be.
   */
  private readQualifiedNameRuns(): string {
    const runs = new Set<string>();
    const rows = this.db.prepare('SELECT DISTINCT qualified_name AS name FROM nodes').all() as Array<{ name: string }>;
    for (const row of rows) {
      for (const run of row.name.toLowerCase().split(/[^a-z0-9]+/)) {
        if (run) runs.add(run);
      }
    }
    return [...runs].join('\n');
  }

  /**
   * The same names as getNodeNamesOfKinds, read through the language index
   * (`+kind` keeps SQLite off the kind one): a project with no node of the
   * language answers at once, where getNodeNamesOfKinds reads every node of
   * the kinds to test its language.
   */
  getNodeNamesOfLanguageKinds(language: Language, kinds: readonly NodeKind[]): string[] {
    const rows = this.db
      .prepare(`SELECT name FROM nodes WHERE language = ? AND +kind IN (${kinds.map(() => '?').join(', ')})`)
      .all(language, ...kinds) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /** The names of a language's nodes of the given kinds (repeats included), decoding nothing else. */
  getNodeNamesOfKinds(language: Language, kinds: readonly NodeKind[]): string[] {
    // `+language`: the kind index narrows further than the language one.
    const rows = this.db
      .prepare(`SELECT name FROM nodes WHERE kind IN (${kinds.map(() => '?').join(', ')}) AND +language = ?`)
      .all(...kinds, language) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /**
   * The import node of every C / C++ `#include`, narrowed to the path it
   * spells and where it is written: the include graph reads nothing else, and
   * decoding every import node of a large C++ project costs several times more.
   */
  getCppIncludeNodes(): Array<Pick<Node, 'id' | 'name' | 'filePath' | 'language' | 'startLine' | 'startColumn'>> {
    if (!this.stmts.getCppIncludeNodes) {
      this.stmts.getCppIncludeNodes = this.db.prepare(
        `SELECT id, name, file_path AS filePath, language, start_line AS startLine, start_column AS startColumn
           FROM nodes WHERE kind = 'import' AND language IN ('c', 'cpp')`
      );
    }
    return this.stmts.getCppIncludeNodes.all() as Array<Pick<Node, 'id' | 'name' | 'filePath' | 'language' | 'startLine' | 'startColumn'>>;
  }

  /**
   * Stream the distinct node names one row at a time — the incremental
   * counterpart to {@link getAllNodeNames} for callers that need to yield
   * to the event loop mid-scan (resolver cache warm-up on multi-million-node
   * indexes). Fresh statement per call: the iterator holds an open cursor.
   */
  *iterateNodeNames(): IterableIterator<string> {
    const stmt = this.db.prepare('SELECT DISTINCT name FROM nodes');
    for (const row of stmt.iterate()) {
      yield (row as { name: string }).name;
    }
  }

  /**
   * Get unresolved references scoped to specific file paths.
   * Uses the idx_unresolved_file_path index for efficient lookup.
   */
  getUnresolvedReferencesByFiles(filePaths: string[]): UnresolvedReference[] {
    if (filePaths.length === 0) return [];

    // Chunk under SQLite's parameter limit: the first sync of a very large repo
    // passes every changed file here, which an unbounded `IN (...)` would bind
    // as one parameter each — exceeding MAX_VARIABLE_NUMBER and aborting with
    // "too many SQL variables". (#540)
    const rows: UnresolvedRefRow[] = [];
    for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const chunkRows = this.db
        .prepare(`SELECT * FROM unresolved_refs WHERE status = 'pending' AND file_path IN (${placeholders})`)
        .all(...chunk) as UnresolvedRefRow[];
      // Append with a loop, never a spread: the INPUT chunk is bounded, but
      // the RESULT rows per chunk are not — a dense recovery sync (e.g. the
      // #1541 self-heal re-indexing hundreds of files) returns more rows than
      // V8 allows as arguments, and `push(...chunkRows)` dies with "Maximum
      // call stack size exceeded", aborting resolution mid-sync (#1558).
      for (const row of chunkRows) rows.push(row);
    }

    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * Delete all unresolved references (after resolution)
   */
  clearUnresolvedReferences(): void {
    this.db.exec('DELETE FROM unresolved_refs');
  }

  /**
   * Delete resolved references by their IDs
   */
  deleteResolvedReferences(fromNodeIds: string[]): void {
    if (fromNodeIds.length === 0) return;
    // Chunk under SQLite's parameter limit, matching every other IN-list in
    // this file. The internal resolution path uses deleteSpecificResolvedReferences
    // instead, but QueryBuilder is part of the public API, so a library consumer
    // passing more ids than SQLITE_MAX_VARIABLE_NUMBER (32766 on the bundled
    // node:sqlite) would otherwise hit "too many SQL variables". (#540, #1001)
    for (let i = 0; i < fromNodeIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = fromNodeIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      this.db.prepare(`DELETE FROM unresolved_refs WHERE from_node_id IN (${placeholders})`).run(...chunk);
    }
  }

  /**
   * Delete specific resolved references by (fromNodeId, referenceName, referenceKind) tuples.
   * More precise than deleteResolvedReferences — only removes refs that were actually resolved.
   */
  deleteSpecificResolvedReferences(refs: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }>): number {
    if (refs.length === 0) return 0;
    const stmt = this.db.prepare(
      'DELETE FROM unresolved_refs WHERE from_node_id = ? AND reference_name = ? AND reference_kind = ?'
    );
    // Returns rows actually removed (SQLite `changes`, summed): the batched
    // resolution loop's non-progress guard keys on this — zero removals from
    // a batch that claimed work is the direct runaway signal (§7a.2).
    let changed = 0;
    const deleteMany = this.db.transaction((items: typeof refs) => {
      for (const ref of items) {
        changed += stmt.run(ref.fromNodeId, ref.referenceName, ref.referenceKind).changes;
      }
    });
    deleteMany(refs);
    return changed;
  }

  /**
   * Delete unresolved-ref rows by row id — the precise cleanup for refs a
   * resolution pass actually processed. The key-tuple variant above also
   * deletes SIBLING rows (same caller calling the same callee at other lines)
   * that a later batch hasn't attempted yet, so when a batch boundary split a
   * caller's same-named call sites, the later sites' edges were silently never
   * created (#1269).
   */
  deleteReferencesByRowIds(rowIds: number[]): number {
    if (rowIds.length === 0) return 0;
    // One transaction for all chunks (each chunk was previously its own
    // implicit transaction = its own WAL commit — measurable on 100k+-ref
    // resolution persists), and the full-size chunk statement is cached so
    // repeat calls skip the re-prepare; only the final partial chunk (if any)
    // prepares ad hoc. Returns rows actually removed (summed `changes`) for
    // the batched loop's non-progress guard (§7a.2).
    let changed = 0;
    this.db.transaction(() => {
      for (let i = 0; i < rowIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = rowIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        if (chunk.length === SQLITE_PARAM_CHUNK_SIZE) {
          if (!this.stmts.deleteRefsByRowIdsFull) {
            const placeholders = new Array(SQLITE_PARAM_CHUNK_SIZE).fill('?').join(',');
            this.stmts.deleteRefsByRowIdsFull = this.db.prepare(
              `DELETE FROM unresolved_refs WHERE id IN (${placeholders})`
            );
          }
          changed += this.stmts.deleteRefsByRowIdsFull.run(...chunk).changes;
        } else {
          const placeholders = chunk.map(() => '?').join(',');
          changed += this.db.prepare(`DELETE FROM unresolved_refs WHERE id IN (${placeholders})`).run(...chunk).changes;
        }
      }
    })();
    return changed;
  }

  /**
   * Mark refs a completed resolution pass could not resolve as status='failed'
   * instead of deleting them (#1240). Failed rows are invisible to the pending
   * count/batch readers (so drain loops and the #1187 orphan sweep still
   * terminate) but stay queryable by name_tail so a later sync can retry them
   * when a changed file introduces a symbol that could satisfy them. name_tail
   * is (re)written here so rows inserted before the v8 migration get their
   * tail the first time they're attempted. A ref's own `nameTail`, when the
   * resolver gave it one, replaces the tail its name gives.
   */
  markReferencesFailed(refs: Array<{ fromNodeId: string; referenceName: string; referenceKind: string; nameTail?: string }>): number {
    if (refs.length === 0) return 0;
    const stmt = this.db.prepare(
      "UPDATE unresolved_refs SET status = 'failed', name_tail = ? WHERE from_node_id = ? AND reference_name = ? AND reference_kind = ?"
    );
    let changed = 0;
    const markMany = this.db.transaction((items: typeof refs) => {
      for (const ref of items) {
        changed += stmt.run(ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind), ref.fromNodeId, ref.referenceName, ref.referenceKind).changes;
      }
    });
    markMany(refs);
    return changed;
  }

  /**
   * Park refs as status='failed' by row id — the precise counterpart of
   * markReferencesFailed, for the same reason as deleteReferencesByRowIds:
   * the key-tuple variant also flips same-key sibling rows in later batches
   * to 'failed' before they were ever attempted (#1269). Resolution outcome
   * can differ per call site (receiver-type inference reads the ref's line),
   * so a sibling must not inherit this row's failure.
   */
  markReferencesFailedByRowIds(refs: Array<{ rowId: number; referenceName: string; referenceKind: string; nameTail?: string }>): number {
    if (refs.length === 0) return 0;
    const stmt = this.db.prepare(
      "UPDATE unresolved_refs SET status = 'failed', name_tail = ? WHERE id = ?"
    );
    let changed = 0;
    const markMany = this.db.transaction((items: typeof refs) => {
      for (const ref of items) {
        changed += stmt.run(ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind), ref.rowId).changes;
      }
    });
    markMany(refs);
    return changed;
  }

  /**
   * Failed refs whose name tail matches one of the given symbol names — the
   * candidates a sync should retry after files carrying those names changed
   * (#1240). Names matching more than `perNameCeiling` failed refs are
   * skipped entirely: at that population a name is external/builtin noise
   * (`get`, `map`, …) that one new definition won't resolve — the same
   * rationale as resolution's AMBIGUOUS_NAME_CEILING (#999) — and retrying an
   * arbitrary subset would be both wasted work and incoherent coverage.
   *
   * A name can also be one of a changed file's `moduleReferenceKeys`, which a
   * route's reference to the module it lazily loads is parked under, and so
   * is a reference through an import binding of the module. Such a binding's
   * reference still waits for its own name too, looked up by its whole name:
   * a fresh index links a binding whose module never resolves it by that
   * name alone, to whichever declaration carries it. A member reference
   * through a binding (`store.get`) waits for its member's name, the tail its
   * name gives, under that name's ceiling, and for its receiver's, looked up
   * as the prefix `store.`: the declaration of a name a barrel forwards is in
   * a file of another name.
   *
   * A module key has a ceiling of its own, `perModuleCeiling`. What waits
   * under it imports a module of that name, so a large population is not
   * noise: it is every importer of a package whose `__init__.py` was missing
   * (`from fastapi import FastAPI` across a whole test suite), which the file
   * that just appeared resolves at once. The ceiling only bounds the work.
   */
  getRetryableFailedReferences(names: string[], perNameCeiling: number = 500, perModuleCeiling: number = 5000): UnresolvedReference[] {
    if (names.length === 0) return [];

    const lookups = [
      { column: 'name_tail', where: "status = 'failed'" },
      // idx_unresolved_failed_module_name; its leading `status` is the
      // equality term that keeps the planner off idx_unresolved_status and
      // idx_unresolved_name, which read hundreds of thousands of rows here.
      { column: 'reference_name', where: MODULE_PARKED_SQL },
      // A member reference's member: idx_unresolved_failed_module_member, for
      // the same reason. A whole name is the lookup above's.
      { column: MEMBER_TAIL_SQL, where: `${MODULE_PARKED_SQL} AND instr(reference_name, '.') > 0` },
    ];
    // Pass 1: per-key counts, chunked under the SQLite parameter limit.
    const counts = lookups.map(({ column, where }) => {
      const byKey = new Map<string, number>();
      for (let i = 0; i < names.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = names.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const found = this.db
          .prepare(`SELECT ${column} AS key, COUNT(*) AS count FROM unresolved_refs WHERE ${where} AND ${column} IN (${placeholders}) GROUP BY ${column}`)
          .all(...chunk) as Array<{ key: string; count: number }>;
        for (const row of found) byKey.set(row.key, row.count);
      }
      return byKey;
    });
    // A member reference parked under its module had its member's name as its
    // tail before, so the two lookups by that name share one ceiling: a name
    // too common to look up stays so wherever its references are parked, and
    // the references still under it are not retried more for it.
    const [byTail, , byMember] = counts;
    const population = (lookup: number, key: string, count: number): number =>
      lookup === 1 ? count : (byTail!.get(key) ?? 0) + (byMember!.get(key) ?? 0);

    const rows = new Map<number, UnresolvedRefRow>();
    for (const [lookup, { column, where }] of lookups.entries()) {
      const retryKeys = [...counts[lookup]!]
        .filter(([key, count]) => (lookup === 0 && isModuleKey(key) ? count <= perModuleCeiling : population(lookup, key, count) <= perNameCeiling))
        .map(([key]) => key);

      // Pass 2: load the surviving rows; a row two lookups find is kept once.
      for (let i = 0; i < retryKeys.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = retryKeys.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const chunkRows = this.db
          .prepare(`SELECT * FROM unresolved_refs WHERE ${where} AND ${column} IN (${placeholders})`)
          .all(...chunk) as UnresolvedRefRow[];
        // Loop, not spread — same V8 argument-limit hazard as
        // getUnresolvedReferencesByFiles (#1558): a large definition delta can
        // select an unbounded number of failed rows per chunk.
        for (const row of chunkRows) rows.set(row.id, row);
      }
    }

    // By receiver: one range of idx_unresolved_failed_module_name per name,
    // `store.` up to `store/` ('/' follows '.'), read one past the ceiling.
    const byReceiver = this.db.prepare(
      `SELECT * FROM unresolved_refs WHERE ${MODULE_PARKED_SQL} AND reference_name >= ? AND reference_name < ? LIMIT ?`
    );
    for (const name of names) {
      if (!RECEIVER_NAME.test(name)) continue;
      const found = byReceiver.all(`${name}.`, `${name}/`, perNameCeiling + 1) as UnresolvedRefRow[];
      if (found.length > perNameCeiling) continue;
      for (const row of found) rows.set(row.id, row);
    }

    return [...rows.values()].map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * Failed `imports` refs a sync should retry once files appear. An import
   * names a file, a folder or a namespace, which the symbol lookup above
   * cannot match, so it is found three ways:
   *  - by `pathKeys` (`importPathKeys` of each added file), as its tail or its
   *    whole name: `package:app/b.dart` waits for a file named `b.dart`, a
   *    bare `#include "b.h"` or `require 'db.php'` is the file's whole name;
   *  - by `names` (the changed files' namespaces and modules), as its whole
   *    name when its tail is something else: a C# `using Foo.Bar` waits for
   *    the namespace node `Foo.Bar`. An import whose tail is the name is the
   *    symbol lookup's, under that lookup's ceiling;
   *  - by `resolvedModules`, module specifiers that now resolve to an added
   *    file, as its whole name: `@excalidraw/common`, which a `tsconfig` path
   *    maps to `packages/common/src/index.ts`, waits under the tail `common`,
   *    which the file's own keys (`src`, `index`) never give.
   * The other lookups share the per-name ceiling of
   * {@link getRetryableFailedReferences}, counted per key; this one has the
   * module ceiling, since a specifier that resolves to the file is no noise.
   *
   * A path key past the ceiling is not all noise, though: `utils` is the stem
   * of a project's own `./utils` and of every `jotai/utils` and
   * `@scope/pkg/utils` alike, and `assert` the name of every binding of
   * `import * as assert from 'assert'`. Such a key is retried for the
   * imports `couldName` accepts, the ones that could name a file the sync
   * added: no noise either, so within the module ceiling.
   */
  getRetryableFailedImports(
    pathKeys: string[],
    names: string[] = [],
    perNameCeiling: number = 500,
    resolvedModules: string[] = [],
    perModuleCeiling: number = 5000,
    couldName?: (ref: UnresolvedReference) => boolean,
  ): UnresolvedReference[] {
    const failedImports = "status = 'failed' AND reference_kind = 'imports'";
    const lookups = [
      { keys: pathKeys, column: 'name_tail', where: failedImports, ceiling: perNameCeiling, couldName },
      { keys: pathKeys, column: 'reference_name', where: failedImports, ceiling: perNameCeiling, couldName },
      { keys: names, column: 'reference_name', where: `${failedImports} AND name_tail != reference_name`, ceiling: perNameCeiling },
      // A module specifier that now resolves to an added file: no noise, so
      // the module ceiling, as for a module key.
      { keys: resolvedModules, column: 'reference_name', where: failedImports, ceiling: perModuleCeiling },
    ];
    const toReference = (row: UnresolvedRefRow): UnresolvedReference => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    });
    const rows = new Map<number, UnresolvedRefRow>();
    for (const { keys, column, where, ceiling, couldName } of lookups) {
      const unique = [...new Set(keys)].filter((key) => key.length > 0);
      // Pass 1: per-key counts, chunked under the SQLite parameter limit.
      const retryKeys: string[] = [];
      const crowdedKeys: string[] = [];
      for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const counts = this.db
          .prepare(`SELECT ${column} AS key, COUNT(*) AS count FROM unresolved_refs WHERE ${where} AND ${column} IN (${placeholders}) GROUP BY ${column}`)
          .all(...chunk) as Array<{ key: string; count: number }>;
        for (const row of counts) {
          if (row.count <= ceiling) retryKeys.push(row.key);
          else if (couldName) crowdedKeys.push(row.key);
        }
      }
      // Pass 2: load the surviving rows; a row two lookups find is kept once.
      for (let i = 0; i < retryKeys.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = retryKeys.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const chunkRows = this.db
          .prepare(`SELECT * FROM unresolved_refs WHERE ${where} AND ${column} IN (${placeholders})`)
          .all(...chunk) as UnresolvedRefRow[];
        for (const row of chunkRows) rows.set(row.id, row);
      }
      // A key past the ceiling: only the imports that could name an added file.
      for (const key of crowdedKeys) {
        const keyRows = this.db
          .prepare(`SELECT * FROM unresolved_refs WHERE ${where} AND ${column} IN (?)`)
          .all(key) as UnresolvedRefRow[];
        const named = keyRows.filter((row) => couldName!(toReference(row)));
        if (named.length > perModuleCeiling) continue;
        for (const row of named) rows.set(row.id, row);
      }
    }

    return [...rows.values()].map(toReference);
  }

  /**
   * The scoped package specifiers (`@excalidraw/common`) of failed imports,
   * each with one file that wrote it — what a `tsconfig` path or a workspace
   * package can map to a project file that a sync adds.
   */
  getFailedScopedImports(): Array<{ name: string; filePath: string; language: Language }> {
    return (this.db
      .prepare(
        `SELECT reference_name AS name, MIN(file_path) AS file_path, language
           FROM unresolved_refs
          WHERE status = 'failed' AND reference_kind = 'imports'
            AND reference_name GLOB '@?*/?*' AND reference_name NOT GLOB '@*/*/*'
          GROUP BY reference_name`
      )
      .all() as Array<{ name: string; file_path: string; language: Language }>)
      .map((row) => ({ name: row.name, filePath: row.file_path, language: row.language }));
  }

  /**
   * Failed imports of the folder the importing file is in or under (`.`,
   * `..`, `../..`). Their tail is empty, since they name a folder only
   * through where they are written, so no added file's keys find them.
   */
  getFailedFolderImports(): UnresolvedReference[] {
    const placeholders = FOLDER_SPECIFIERS.map(() => '?').join(',');
    return (this.db
      .prepare(
        `SELECT * FROM unresolved_refs
          WHERE status = 'failed' AND reference_kind = 'imports' AND reference_name IN (${placeholders})`
      )
      .all(...FOLDER_SPECIFIERS) as UnresolvedRefRow[])
      .map((row) => ({
        fromNodeId: row.from_node_id,
        referenceName: row.reference_name,
        referenceKind: row.reference_kind as EdgeKind,
        line: row.line,
        column: row.col,
        candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
        filePath: row.file_path,
        language: row.language as Language,
        rowId: row.id,
      }));
  }

  /**
   * Failed `calls` refs whose name tail is one of `tails` — the navigation
   * calls (`history.push`, `navigate`) a sync looks through after a route
   * appeared or went away. Read through the failed-tail index, and a call
   * through an import binding, parked under its module (`router.push` →
   * 'module:router'), through the module-member index; the caller decides on
   * each whole name.
   */
  getFailedCallsByTail(tails: string[]): Array<{ rowId: number; referenceName: string; filePath: string }> {
    const out: Array<{ rowId: number; referenceName: string; filePath: string }> = [];
    const unique = [...new Set(tails)];
    for (let i = 0; i < unique.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, reference_name, file_path FROM unresolved_refs
            WHERE status = 'failed' AND reference_kind = 'calls' AND name_tail IN (${placeholders})
           UNION ALL
           SELECT id, reference_name, file_path FROM unresolved_refs
            WHERE ${MODULE_PARKED_SQL} AND reference_kind = 'calls' AND ${MEMBER_TAIL_SQL} IN (${placeholders})`
        )
        .all(...chunk, ...chunk) as Array<{ id: number; reference_name: string; file_path: string }>;
      for (const row of rows) out.push({ rowId: row.id, referenceName: row.reference_name, filePath: row.file_path });
    }
    return out;
  }

  /**
   * The `navigates` edges a router's resolver made (not a synthesizer's), with
   * the source file and language a resurrection needs — the navigation calls
   * a sync re-resolves after a route appeared or went away.
   */
  getResolvedNavigations(): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    const rows = this.db
      .prepare(
        `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language
           FROM edges e
           JOIN nodes src ON src.id = e.source
          WHERE e.kind = 'navigates' AND (e.provenance IS NULL OR e.provenance != 'heuristic')`
      )
      .all() as Array<EdgeRow & { source_file_path: string; source_language: Language }>;
    return rows.map((row) => ({
      ...rowToEdge(row),
      edgeId: row.id,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
    }));
  }

  /**
   * The keys failed references wait for a module under (`module:pages`), each
   * once. Reads only the failed rows parked under such keys: a range of
   * idx_unresolved_failed_tail, or the whole of
   * idx_unresolved_failed_module_name.
   */
  getFailedModuleKeys(): string[] {
    return (this.db
      .prepare(`SELECT DISTINCT name_tail AS key FROM unresolved_refs WHERE status = 'failed' AND name_tail GLOB 'module:*'`)
      .all() as Array<{ key: string }>).map((row) => row.key);
  }

  /**
   * Put failed refs back in the pending set, for the next resolution pass —
   * the sync's orphan sweep — to try again. Returns the number re-opened.
   */
  reopenFailedReferences(rowIds: number[]): number {
    if (rowIds.length === 0) return 0;
    let changed = 0;
    this.db.transaction(() => {
      for (let i = 0; i < rowIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = rowIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        changed += this.db
          .prepare(`UPDATE unresolved_refs SET status = 'pending' WHERE status = 'failed' AND id IN (${placeholders})`)
          .run(...chunk).changes;
      }
    })();
    return changed;
  }

  /** The highest edge id so far: edges inserted later have higher ids (AUTOINCREMENT). */
  getMaxEdgeId(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM edges').get() as { id: number }).id;
  }

  /**
   * Resolution edges whose TARGET symbol is named one of `names` — the edges a
   * sync must re-resolve after `names` gained or lost a definition (CG-33).
   *
   * Resolution binds a reference to a node whose name matches the reference's
   * tail, and it picks among ALL same-named definitions project-wide. So adding
   * or removing one definition of `pct` changes the answer for every `pct(...)`
   * reference in the repo — including references in files this sync never
   * touches, whose edges nothing else revisits. Those edges' current target is,
   * by that same rule, a node named `pct`, which is why the target's name is a
   * sufficient (and index-backed, via idx_nodes_name) way to find them without
   * a schema change or a scan of edge metadata.
   *
   * Returns the source file/language alongside each edge so the caller can
   * resurrect it as its original reference. Excludes `provenance='heuristic'`
   * (synthesized dispatch edges are not resolution output and carry no refName
   * stamp to resurrect from — deleting one would be a permanent loss).
   *
   * Names matching more than `perNameCeiling` edges are skipped entirely, same
   * rationale and same default as {@link getRetryableFailedReferences}: at that
   * population the name is generic (`get`, `clear`, …), one definition changing
   * won't flip most of them, and rebinding an arbitrary subset is both wasted
   * work and incoherent coverage.
   *
   * With `countedUpToEdgeId`, only edges up to that id count toward the
   * ceiling: the ones a sync's failed-ref retry made just now were resolved
   * against the graph this sync built, and relinking every `from django.urls
   * import path` must not push `path` over the ceiling and leave the edges the
   * new definitions moved unrebound. They are still returned under a name
   * that stays below it.
   */
  getResolutionEdgesByTargetName(
    names: string[],
    perNameCeiling: number = 500,
    countedUpToEdgeId?: number
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    if (names.length === 0) return [];

    // Pass 1: per-name edge counts, chunked under the SQLite parameter limit.
    const keep: string[] = [];
    const counted = countedUpToEdgeId === undefined ? '' : 'AND e.id <= ?';
    for (let i = 0; i < names.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = names.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const counts = this.db
        .prepare(
          `SELECT tgt.name AS name, COUNT(*) AS count
             FROM edges e
             JOIN nodes tgt ON tgt.id = e.target
            WHERE tgt.name IN (${placeholders})
              AND (e.provenance IS NULL OR e.provenance != 'heuristic')
              ${counted}
            GROUP BY tgt.name`
        )
        .all(...chunk, ...(countedUpToEdgeId === undefined ? [] : [countedUpToEdgeId])) as Array<{ name: string; count: number }>;
      for (const row of counts) {
        if (row.count <= perNameCeiling) keep.push(row.name);
      }
    }
    if (keep.length === 0) return [];

    // Pass 2: load the surviving edges with the source file context a
    // resurrection needs.
    const out: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> = [];
    for (let i = 0; i < keep.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = keep.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language
             FROM edges e
             JOIN nodes tgt ON tgt.id = e.target
             JOIN nodes src ON src.id = e.source
            WHERE tgt.name IN (${placeholders})
              AND (e.provenance IS NULL OR e.provenance != 'heuristic')`
        )
        .all(...chunk) as Array<EdgeRow & { source_file_path: string; source_language: Language }>;
      for (const row of rows) {
        out.push({
          ...rowToEdge(row),
          edgeId: row.id,
          sourceFilePath: row.source_file_path,
          sourceLanguage: row.source_language,
        });
      }
    }
    return out;
  }

  /**
   * The resolution edges out of route nodes that a change to `filePaths` can
   * move: from a route in another file, to a node of one of `filePaths`, or to
   * a value declared beside the route — what a route rendering
   * `const Docs = lazy(() => import('./pages/Docs'))` binds to while that
   * module is missing. Returned with the route's file and language, which a
   * resurrection needs, in the order they were written, so references put
   * back resolve in that order again. Synthesized edges carry no reference to
   * resurrect and are left out.
   */
  getRouteEdgesMovedBy(filePaths: readonly string[]): Array<Edge & {
    edgeId: number;
    sourceFilePath: string;
    sourceLanguage: Language;
  }> {
    if (filePaths.length === 0) return [];
    const files = JSON.stringify(filePaths);
    const rows = this.db
      .prepare(
        `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language
           FROM nodes src
           JOIN edges e ON e.source = src.id
           JOIN nodes tgt ON tgt.id = e.target
          WHERE src.kind = 'route'
            AND e.kind != 'contains'
            AND (e.provenance IS NULL OR e.provenance != 'heuristic')
            AND src.file_path NOT IN (SELECT value FROM json_each(?))
            AND (tgt.file_path IN (SELECT value FROM json_each(?))
              OR (tgt.file_path = src.file_path AND tgt.kind IN ('constant', 'variable')))
          ORDER BY e.id`
      )
      .all(files, files) as Array<EdgeRow & { source_file_path: string; source_language: Language }>;
    return rows.map((row) => ({
      ...rowToEdge(row),
      edgeId: row.id,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
    }));
  }

  /**
   * Every resolution edge leaving a node of `language` — the re-resolution set
   * when a project-wide input to that language's import resolution changes
   * (Python package roots). Same exclusion as
   * {@link getResolutionEdgesByTargetName}: synthesized edges carry no refName
   * stamp and are left alone.
   */
  getResolutionEdgesBySourceLanguage(
    language: Language
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    const rows = this.db
      .prepare(
        `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language
           FROM edges e
           JOIN nodes src ON src.id = e.source
          WHERE src.language = ?
            AND e.kind != 'contains'
            AND (e.provenance IS NULL OR e.provenance != 'heuristic')`
      )
      .all(language) as Array<EdgeRow & { source_file_path: string; source_language: Language }>;
    return rows.map((row) => ({
      ...rowToEdge(row),
      edgeId: row.id,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
    }));
  }

  /**
   * Resolution edges leaving a `language` node whose TARGET is in one of
   * `targetFiles`, or whose SOURCE is under one of `sourceDirs` — the narrow
   * re-resolution set when modules or packages appear or vanish below an
   * unchanged set of Python roots.
   */
  getResolutionEdgesTouchingFiles(
    language: Language,
    targetFiles: string[],
    sourceDirs: string[],
    importNodeSegments: string[] = []
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    // Collect candidate edge ids through narrow indexed lookups, then load
    // the full rows edge-first (CROSS JOIN pins the join order; left to
    // itself the planner drove the query from the language index and one
    // rename took 18 s).
    const candidates = new Set<number>();
    const idsWhere = (column: 'source' | 'target', nodeIds: string[]): void => {
      for (let i = 0; i < nodeIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = nodeIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const rows = this.db
          .prepare(`SELECT id FROM edges WHERE ${column} IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk) as Array<{ id: number }>;
        for (const r of rows) candidates.add(r.id);
      }
    };
    // Edges into the affected module files.
    for (let i = 0; i < targetFiles.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = targetFiles.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const nodes = this.db
        .prepare(`SELECT id FROM nodes WHERE file_path IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Array<{ id: string }>;
      idsWhere('target', nodes.map((n) => n.id));
    }
    // Edges out of a changed package: its nodes by an index range on the
    // path (`dir/` up to `dir0`, the character after '/').
    for (const dir of sourceDirs) {
      const nodes = (dir === ''
        ? this.db.prepare('SELECT id FROM nodes WHERE language = ?').all(language)
        : this.db
            .prepare('SELECT id FROM nodes WHERE file_path >= ? AND file_path < ?')
            .all(`${dir}/`, `${dir}0`)) as Array<{ id: string }>;
      idsWhere('source', nodes.map((n) => n.id));
    }
    // Imports the resolver couldn't place and bound to their own `import`
    // node rather than parking as a failure, matched by the module name they
    // spell: ONE read of the language's import nodes, filtered here. (A LIKE
    // scan of the edges per name measured ~225 ms each on django's 213k.)
    if (importNodeSegments.length > 0) {
      const wanted = new Set(importNodeSegments);
      const nodes = this.db
        .prepare("SELECT id, name FROM nodes WHERE kind = 'import' AND language = ?")
        .all(language) as Array<{ id: string; name: string }>;
      idsWhere('target', nodes.filter((n) => n.name.split('.').some((seg) => wanted.has(seg))).map((n) => n.id));
    }
    return this.loadResolutionEdges(language, [...candidates]);
  }

  /**
   * Resolution edges leaving any node of `files` — the candidates when an
   * importer's bindings may have moved (a Python package's `__init__.py`
   * edited). The caller narrows them by the names each file binds.
   */
  getResolutionEdgesFromFiles(
    language: Language,
    files: string[]
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    const ids: number[] = [];
    for (let i = 0; i < files.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = files.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const rows = this.db
        .prepare(
          `SELECT e.id AS id FROM nodes n CROSS JOIN edges e ON e.source = n.id
            WHERE n.file_path IN (${chunk.map(() => '?').join(',')})`
        )
        .all(...chunk) as Array<{ id: number }>;
      for (const r of rows) ids.push(r.id);
    }
    return this.loadResolutionEdges(language, ids);
  }

  /**
   * Full rows for resolution edges by id, loaded edge-first (CROSS JOIN pins
   * the join order; left to itself the planner drove the query from the
   * language index and one rename took 18 s).
   */
  private loadResolutionEdges(
    language: Language,
    ids: number[]
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    type Row = EdgeRow & { source_file_path: string; source_language: Language };
    const out: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> = [];
    for (let i = 0; i < ids.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const rows = this.db
        .prepare(
          `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language
             FROM edges e
             CROSS JOIN nodes src ON src.id = e.source
             CROSS JOIN nodes tgt ON tgt.id = e.target
            WHERE e.id IN (${chunk.map(() => '?').join(',')})
              AND src.language = ?
              AND e.kind != 'contains'
              AND (e.provenance IS NULL OR e.provenance != 'heuristic')`
        )
        .all(...chunk, language) as Row[];
      for (const row of rows) {
        out.push({ ...rowToEdge(row), edgeId: row.id, sourceFilePath: row.source_file_path, sourceLanguage: row.source_language });
      }
    }
    return out;
  }

  /**
   * Re-queue a language's parked failures in `names`' files whose reference
   * starts with one of the names bound there (`N`, `N.run`).
   */
  requeueFailedReferencesBinding(language: Language, names: Map<string, Set<string>>): number {
    const files = [...names.keys()];
    const ids: number[] = [];
    for (let i = 0; i < files.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = files.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const rows = this.db
        .prepare(
          `SELECT id, file_path, reference_name FROM unresolved_refs
            WHERE status = 'failed' AND language = ? AND file_path IN (${chunk.map(() => '?').join(',')})`
        )
        .all(language, ...chunk) as Array<{ id: number; file_path: string; reference_name: string }>;
      for (const r of rows) {
        if (names.get(r.file_path)?.has(r.reference_name.split('.')[0]!)) ids.push(r.id);
      }
    }
    let changed = 0;
    this.db.transaction(() => {
      for (let i = 0; i < ids.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        changed += this.db
          .prepare(`UPDATE unresolved_refs SET status = 'pending' WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .run(...chunk).changes;
      }
    })();
    return changed;
  }

  /**
   * Return a language's parked (status='failed') refs to the pending set —
   * all of them, or only those naming one of `segments` as a dotted part
   * (`x`, `a.x`, `x.b`, `.x`).
   */
  requeueFailedReferencesByLanguage(language: Language, segments?: string[], files?: Set<string>): number {
    const sql = "UPDATE unresolved_refs SET status = 'pending' WHERE status = 'failed' AND language = ?";
    if (!segments) return this.db.prepare(sql).run(language).changes;
    if (segments.length === 0) return 0;
    // One read of the parked rows, matched here, then an update by id.
    const wanted = new Set(segments);
    const ids = (
      this.db
        .prepare("SELECT id, reference_name, file_path FROM unresolved_refs WHERE status = 'failed' AND language = ?")
        .all(language) as Array<{ id: number; reference_name: string; file_path: string }>
    )
      .filter((r) => r.reference_name.split('.').some((seg) => wanted.has(seg)))
      .map((r) => {
        files?.add(r.file_path);
        return r.id;
      });
    let changed = 0;
    this.db.transaction(() => {
      for (let i = 0; i < ids.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        changed += this.db
          .prepare(`UPDATE unresolved_refs SET status = 'pending' WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .run(...chunk).changes;
      }
    })();
    return changed;
  }

  /** Return parked references from the named files to the pending set. */
  requeueFailedReferencesInFiles(filePaths: string[]): void {
    if (filePaths.length === 0) return;
    this.db.transaction(() => {
      for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        this.db.prepare(
          `UPDATE unresolved_refs INDEXED BY idx_unresolved_file_path
            SET status = 'pending' WHERE status = 'failed' AND file_path IN (${chunk.map(() => '?').join(',')})`
        ).run(...chunk);
      }
    })();
  }

  /** Delete edges by primary key — the rebind pass's half of a re-resolution. */
  deleteEdgesByIds(edgeIds: number[]): number {
    if (edgeIds.length === 0) return 0;
    let changed = 0;
    this.db.transaction(() => {
      for (let i = 0; i < edgeIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = edgeIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        changed += this.db.prepare(`DELETE FROM edges WHERE id IN (${placeholders})`).run(...chunk).changes;
      }
    })();
    return changed;
  }

  /**
   * Replace resolution edges with their original unresolved references as one
   * transaction. If ref insertion fails, the edge deletion is rolled back.
   */
  /**
   * Resolution edges whose answer was read from other files
   * (`metadata.typeFrom` — python attribute types, see
   * `resurrectTypeDependentEdges`), with the source file context a
   * resurrection needs. One scan; only python attribute calls carry the key.
   */
  getEdgesWithTypeFrom(): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    const rows = this.db
      .prepare(
        `SELECT e.*, src.file_path AS source_file_path, src.language AS source_language
           FROM edges e
           JOIN nodes src ON src.id = e.source
          WHERE e.metadata LIKE '%"typeFrom"%'`
      )
      .all() as Array<EdgeRow & { source_file_path: string; source_language: Language }>;
    return rows.map((row) => ({
      ...rowToEdge(row),
      edgeId: row.id,
      sourceFilePath: row.source_file_path,
      sourceLanguage: row.source_language,
    }));
  }

  /** What the parameter-flow pass reads and writes. */
  get parameterFlows(): ParameterFlowQueries {
    return (this.flowQueries ??= new ParameterFlowQueries(this.db, this));
  }

  /**
   * The python files whose failed attribute-chain refs (`self.client.send`,
   * `make().send`) an edit to `filePaths` can affect. Such an answer is read
   * only from files reached through imports — the owner class, its bases, a
   * factory and the class it returns are each looked up through the imports
   * of the file before — so these are the files that import a touched file,
   * directly or within `depth` hops, and the touched files themselves.
   */
  getPythonImporterClosure(filePaths: string[], depth: number = 6): string[] {
    const closure = new Set<string>(filePaths);
    let frontier = [...filePaths];
    for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (let i = 0; i < frontier.length; i += SQLITE_PARAM_CHUNK_SIZE) {
        const chunk = frontier.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT DISTINCT src.file_path AS file_path
               FROM edges e
               JOIN nodes tgt ON tgt.id = e.target
               JOIN nodes src ON src.id = e.source
              WHERE e.kind = 'imports' AND tgt.file_path IN (${placeholders}) AND src.language = 'python'`
          )
          .all(...chunk) as Array<{ file_path: string }>;
        for (const row of rows) {
          if (!closure.has(row.file_path)) {
            closure.add(row.file_path);
            next.push(row.file_path);
          }
        }
      }
      frontier = next;
    }
    return [...closure];
  }

  /**
   * The failed python attribute-chain refs — one attribute hop
   * (`self.client.send`) or a call receiver (`make().send`) — in `filePaths`,
   * as just the columns a sync needs to choose among them.
   */
  getFailedPythonAttrRefKeys(filePaths: string[]): Array<{ id: number; fromNodeId: string; referenceName: string; filePath: string }> {
    // One scan, filtered here: a closure is often most of the project, and a
    // `file_path IN (...)` per chunk re-runs the GLOB filters over every row.
    const wanted = new Set(filePaths);
    const rows = this.db
      .prepare(`SELECT id, from_node_id, reference_name, file_path FROM unresolved_refs WHERE ${FAILED_PY_ATTR_REF}`)
      .all() as Array<{ id: number; from_node_id: string; reference_name: string; file_path: string }>;
    const out: Array<{ id: number; fromNodeId: string; referenceName: string; filePath: string }> = [];
    for (const r of rows) {
      if (wanted.has(r.file_path)) out.push({ id: r.id, fromNodeId: r.from_node_id, referenceName: r.reference_name, filePath: r.file_path });
    }
    return out;
  }

  /** Failed two-part calls with a preceding module-level receiver class, in the importer closure only. */
  getFailedPythonExplicitParentCallIds(filePaths: string[], limit: number): number[] {
    const ids: number[] = [];
    for (let i = 0; i < filePaths.length && ids.length < limit; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const values = chunk.map(() => '(?)').join(', ');
      // Look up each affected file through its index. Index the class names
      // once per chunk rather than searching every class for each failed call.
      const rows = this.db.prepare(
        `WITH wanted(file_path) AS (VALUES ${values}),
              classes AS MATERIALIZED (
                SELECT n.file_path, n.name, min(n.start_line) AS first_line
                  FROM wanted w
                  CROSS JOIN nodes n INDEXED BY idx_nodes_kind
                 WHERE n.kind = 'class' AND n.file_path = w.file_path AND n.language = 'python'
                   AND n.qualified_name = n.name AND n.start_column = 0
                 GROUP BY n.file_path, n.name
              )
         SELECT r.id
           FROM wanted w
           CROSS JOIN unresolved_refs r INDEXED BY idx_unresolved_file_path
           CROSS JOIN classes c
          WHERE r.file_path = w.file_path AND r.status = 'failed' AND r.language = 'python'
            AND r.reference_kind = 'calls'
            AND r.reference_name GLOB '[A-Za-z_]*.[A-Za-z_]*'
            AND r.reference_name NOT GLOB '*.*.*'
            AND c.file_path = r.file_path AND c.first_line < r.line
            AND c.name = substr(r.reference_name, 1, instr(r.reference_name, '.') - 1)
          LIMIT ?`
      ).all(...chunk, limit - ids.length) as Array<{ id: number }>;
      for (const row of rows) ids.push(row.id);
    }
    return ids;
  }

  /** Unresolved refs by row id. */
  getUnresolvedReferencesByIds(ids: number[]): UnresolvedReference[] {
    const rows: UnresolvedRefRow[] = [];
    for (let i = 0; i < ids.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const chunkRows = this.db
        .prepare(`SELECT * FROM unresolved_refs WHERE id IN (${placeholders})`)
        .all(...chunk) as UnresolvedRefRow[];
      for (const row of chunkRows) rows.push(row);
    }
    return rows.map((row) => ({
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
      rowId: row.id,
    }));
  }

  /**
   * The python files with an edge of one of `kinds` into a node of `filePath`
   * whose kind is one of `targetKinds` — who subclasses, calls or constructs
   * what a file defines.
   */
  getPythonFilesWithEdgesInto(filePath: string, kinds: string[], targetKinds: string[]): string[] {
    const kp = kinds.map(() => '?').join(',');
    const tp = targetKinds.map(() => '?').join(',');
    return (this.db
      .prepare(
        `SELECT DISTINCT src.file_path AS file_path
           FROM edges e
           JOIN nodes tgt ON tgt.id = e.target
           JOIN nodes src ON src.id = e.source
          WHERE tgt.file_path = ? AND e.kind IN (${kp}) AND tgt.kind IN (${tp})
            AND src.language = 'python' AND src.file_path != ?`
      )
      .all(filePath, ...kinds, ...targetKinds, filePath) as Array<{ file_path: string }>).map((r) => r.file_path);
  }

  replaceResolutionEdgesWithUnresolvedRefs(
    edgeIds: number[],
    refs: UnresolvedReference[]
  ): number {
    return this.db.transaction(() => {
      const changed = this.deleteEdgesByIds(edgeIds);
      this.insertUnresolvedRefsBatch(refs);
      return changed;
    })();
  }

  /**
   * Distinct node names present in the given files — the symbol names a sync
   * pass uses to look up retryable failed refs after those files changed.
   * `kinds` narrows them to nodes of those kinds.
   */
  getNodeNamesByFiles(filePaths: string[], kinds?: readonly NodeKind[]): string[] {
    if (filePaths.length === 0) return [];
    const kindFilter = kinds ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : '';
    const names = new Set<string>();
    for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT DISTINCT name FROM nodes WHERE file_path IN (${placeholders})${kindFilter}`)
        .all(...chunk, ...(kinds ?? [])) as Array<{ name: string }>;
      for (const row of rows) names.add(row.name);
    }
    return [...names];
  }

  /**
   * Distinct `file\0name` pairs defined by the given files — the shape sync's
   * definition delta needs (CG-33).
   *
   * Deliberately NOT `getNodeNamesByFiles`: a bare name set is taken over the
   * WHOLE changed batch, so a name that moves between two files in one commit
   * (or exists in one changed file and is newly added to another) appears on
   * both sides and cancels out of the symmetric difference — even though a
   * definition genuinely appeared or vanished and every reference to that name
   * repo-wide may now bind elsewhere. Keying by file makes each definition its
   * own fact, so the move is seen as one removal plus one addition.
   *
   * Without an object literal's data members (#3408): no reference binds to
   * one, so a comment written above a field named `id` must not send every
   * reference to an `id` in the project back to be resolved.
   */
  getNodeNamePairsByFiles(filePaths: string[]): Set<string> {
    const pairs = new Set<string>();
    if (filePaths.length === 0) return pairs;
    for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT file_path, name, SUM(language = 'python' AND kind IN ('function', 'method')) AS python_defs
                    FROM nodes WHERE file_path IN (${placeholders}) AND NOT ${OBJECT_DATA_MEMBER_SQL} GROUP BY file_path, name`)
        .all(...chunk) as Array<{ file_path: string; name: string; python_defs: number }>;
      // NUL-joined: a path or a symbol name can contain a space, never a NUL.
      // A Python name a file defines more than once (typing.overload stubs and
      // the def below them) also counts its defs, behind a \u0001 in the file's
      // half: adding or removing the implementation moves every call to the
      // name (#2963) while the set of names stays the same.
      for (const row of rows) {
        const file = row.python_defs > 1 ? `${row.file_path}\u0001${row.python_defs}` : row.file_path;
        pairs.add(`${file}\0${row.name}`);
      }
    }
    return pairs;
  }

  /**
   * The `file\0statement` pairs of the `export … from` statements in
   * `filePaths` (#2978). Each is an import node named by the module it names,
   * with the statement as its signature, so a re-export pointed at another
   * module, taken away, added, or passing other names on changes a pair, and a
   * plain `import` does not. Same shape as {@link getNodeNamePairsByFiles}.
   */
  getReExportStatementsByFiles(filePaths: string[]): Set<string> {
    const pairs = new Set<string>();
    if (filePaths.length === 0) return pairs;
    for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT DISTINCT file_path, signature FROM nodes
                   WHERE kind = 'import' AND file_path IN (${placeholders}) AND signature LIKE 'export%'`)
        .all(...chunk) as Array<{ file_path: string; signature: string }>;
      for (const row of rows) pairs.add(`${row.file_path}\0${row.signature}`);
    }
    return pairs;
  }

  // ===========================================================================
  // Statistics
  // ===========================================================================

  /**
   * Lightweight (nodes, edges) count snapshot. Used around an index/sync
   * run to compute true additions across extraction + resolution +
   * synthesis — the per-phase counter in the orchestrator only sees
   * extraction's contribution, which is why the CLI summary under-reported
   * the edge count (resolution + synthesizer edges were invisible).
   */
  getNodeAndEdgeCount(): { nodes: number; edges: number } {
    return this.db
      .prepare('SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM edges) AS edges')
      .get() as { nodes: number; edges: number };
  }

  /**
   * For each language, how many files it has and how many yielded a symbol: a
   * node other than the file's own. More than one stored node settles a row, so
   * `nodes` is only probed for the few it can't, such as a file whose one symbol
   * came from a framework pass. Probing every row costs as much as the whole of
   * getStats() on a 14,000-file index; this costs a tenth of that. Not part of
   * getStats() either way, because every explore runs that.
   */
  getParsedFileCounts(): Array<{ language: Language; files: number; parsed: number }> {
    return this.db
      .prepare(`
        SELECT f.language AS language, COUNT(*) AS files,
          SUM(CASE
            WHEN f.node_count > 1 THEN 1
            WHEN EXISTS (SELECT 1 FROM nodes n WHERE n.file_path = f.path AND n.kind <> 'file') THEN 1
            ELSE 0
          END) AS parsed
        FROM files f
        GROUP BY f.language
        ORDER BY f.language
      `)
      .all() as Array<{ language: Language; files: number; parsed: number }>;
  }

  /**
   * Get graph statistics
   */
  getStats(): GraphStats {
    // Single query for all three aggregate counts
    const counts = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM nodes) AS node_count,
        (SELECT COUNT(*) FROM edges) AS edge_count,
        (SELECT COUNT(*) FROM files) AS file_count
    `).get() as { node_count: number; edge_count: number; file_count: number };

    const nodesByKind = {} as Record<NodeKind, number>;
    const nodeKindRows = this.db
      .prepare('SELECT kind, COUNT(*) as count FROM nodes GROUP BY kind')
      .all() as Array<{ kind: string; count: number }>;
    for (const row of nodeKindRows) {
      nodesByKind[row.kind as NodeKind] = row.count;
    }

    const edgesByKind = {} as Record<EdgeKind, number>;
    const edgeKindRows = this.db
      .prepare('SELECT kind, COUNT(*) as count FROM edges GROUP BY kind')
      .all() as Array<{ kind: string; count: number }>;
    for (const row of edgeKindRows) {
      edgesByKind[row.kind as EdgeKind] = row.count;
    }

    const filesByLanguage = {} as Record<Language, number>;
    const languageRows = this.db
      .prepare('SELECT language, COUNT(*) as count FROM files GROUP BY language')
      .all() as Array<{ language: string; count: number }>;
    for (const row of languageRows) {
      filesByLanguage[row.language as Language] = row.count;
    }

    return {
      nodeCount: counts.node_count,
      edgeCount: counts.edge_count,
      fileCount: counts.file_count,
      nodesByKind,
      edgesByKind,
      filesByLanguage,
      dbSizeBytes: 0, // Set by caller using DatabaseConnection.getSize()
      walSizeBytes: 0, // Set by caller using DatabaseConnection.getWalSizeBytes()
      lastUpdated: Date.now(),
    };
  }

  // ===========================================================================
  // Project Metadata
  // ===========================================================================

  /**
   * Get a metadata value by key
   */
  getMetadata(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /**
   * Set a metadata key-value pair (upsert)
   */
  setMetadata(key: string, value: string): void {
    this.db.prepare(
      'INSERT INTO project_metadata (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).run(key, value, Date.now());
  }

  getShopifyJsonOwners(): Map<string, string | null> {
    // Keep the metadata key used before plain Liquid owners were recorded.
    const entries = safeJsonParse<unknown>(this.getMetadata('shopify_json_owners') ?? '[]', []);
    const owners = new Map<string, string | null>();
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && (typeof entry[1] === 'string' || entry[1] === null)) {
          owners.set(entry[0], entry[1]);
        }
      }
    }
    return owners;
  }

  setShopifyJsonOwners(owners: Map<string, string | null>): void {
    this.setMetadata('shopify_json_owners', JSON.stringify([...owners]));
  }

  /**
   * Get all metadata as a key-value record
   */
  getAllMetadata(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM project_metadata').all() as { key: string; value: string }[];
    const result: Record<string, string> = {};
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result;
  }

  /**
   * Clear all data from the database
   */
  clear(): void {
    this.nodeCache.clear();
    this.db.transaction(() => {
      this.db.exec('DELETE FROM unresolved_refs');
      this.db.exec('DELETE FROM edges');
      this.db.exec('DELETE FROM nodes');
      this.db.exec('DELETE FROM files');
    })();
  }
}

/**
 * Turn the module aggregation's one result set into its two answers.
 *
 * The query groups by module pair AND kind AND symbol names, because the join
 * is what costs and a finer grouping rides along free. That leaves two folds:
 * counts per (module, module, kind) for the map's link weights, and the busiest
 * symbol pairs per link for its tooltip.
 *
 * Pairs are ranked `declared` first and only then by raw count, so a link's
 * tooltip names the symbols the source actually points at rather than whichever
 * `has`/`get`/`run` happened to name-match most often. Only `pairKinds` are
 * eligible: "Config to Config" is real traffic but not an interesting row.
 */
interface ModuleGroupRow {
  source: string;
  target: string;
  kind: EdgeKind;
  from: string;
  to: string;
  count: number;
  declared: number;
  uncertain: number;
}

interface ModuleLinkTotal {
  source: string;
  target: string;
  kind: EdgeKind;
  count: number;
  declared: number;
  uncertain: number;
}

interface ModulePairTotal {
  source: string;
  target: string;
  from: string;
  to: string;
  count: number;
  declared: number;
}

function foldModuleRows(
  rows: ReadonlyArray<ModuleGroupRow>,
  options: { topPairsPerLink: number; pairKinds: readonly EdgeKind[] }
): { links: ModuleLinkTotal[]; pairs: ModulePairTotal[] } {
  // A module id is a path and may contain anything printable, so the key
  // separator has to be something a path cannot hold.
  const SEP = '\u0000';
  const links = new Map<string, ModuleLinkTotal>();
  const pairKinds = new Set(options.pairKinds);
  const wantPairs = options.topPairsPerLink > 0 && pairKinds.size > 0;
  const pairTotals = new Map<string, ModulePairTotal>();

  for (const row of rows) {
    const linkKey = `${row.source}${SEP}${row.target}${SEP}${row.kind}`;
    const link = links.get(linkKey);
    if (link) {
      link.count += row.count;
      link.declared += row.declared;
      link.uncertain += row.uncertain;
    } else {
      links.set(linkKey, {
        source: row.source,
        target: row.target,
        kind: row.kind,
        count: row.count,
        declared: row.declared,
        uncertain: row.uncertain,
      });
    }

    // Only the confident half of a row can be named: an uncertain edge is a
    // guess, and printing "a to b, 12" for twelve guesses is the map claiming
    // something it does not know.
    if (!wantPairs || row.count === 0 || !pairKinds.has(row.kind)) continue;
    const pairKey = `${row.source}${SEP}${row.target}${SEP}${row.from}${SEP}${row.to}`;
    const pair = pairTotals.get(pairKey);
    if (pair) {
      pair.count += row.count;
      pair.declared += row.declared;
    } else {
      pairTotals.set(pairKey, {
        source: row.source,
        target: row.target,
        from: row.from,
        to: row.to,
        count: row.count,
        declared: row.declared,
      });
    }
  }

  const byLink = new Map<string, ModulePairTotal[]>();
  for (const pair of pairTotals.values()) {
    const key = `${pair.source}${SEP}${pair.target}`;
    let list = byLink.get(key);
    if (!list) byLink.set(key, (list = []));
    list.push(pair);
  }
  const pairs: ModulePairTotal[] = [];
  for (const list of byLink.values()) {
    list.sort(
      (a, b) =>
        b.declared - a.declared ||
        b.count - a.count ||
        a.from.localeCompare(b.from) ||
        a.to.localeCompare(b.to)
    );
    for (const pair of list.slice(0, options.topPairsPerLink)) pairs.push(pair);
  }

  return { links: [...links.values()], pairs };
}
