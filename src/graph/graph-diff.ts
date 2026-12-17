/**
 * Difference between two code graphs (two git refs), read by `codegraph diff`.
 *
 * Node ids are not comparable across graphs: they hash the start line, so a
 * line shift renames every symbol below it. Symbols are matched on
 * `(file, kind, qualified name)` instead, with an ordinal to tell apart
 * overloads that share one. This module is a pure function of plain snapshots,
 * so it needs neither git nor SQLite to test.
 */
import type { AliasMap } from '../resolution/path-aliases';
import type { FileTree } from './local-imports';
import { acceptsSameCalls } from './signature-compat';

export interface SnapshotNodeInput {
  id: string;
  kind: string;
  name: string;
  qualifiedName: string;
  filePath: string;
  startLine: number;
  signature?: string;
  returnType?: string;
  visibility?: string;
  isExported?: boolean;
  isAsync?: boolean;
  isStatic?: boolean;
  isAbstract?: boolean;
  decorators?: string[];
  /** Hash of the symbol's source text, when the caller could compute one. */
  bodyHash?: string;
}

export interface SnapshotEdgeInput {
  source: string;
  target: string;
  kind: string;
  /** As the index stores it; `resolvedBy` says how the link was found. */
  metadata?: Record<string, unknown>;
}

export interface SnapNode {
  key: string;
  kind: string;
  name: string;
  qualifiedName: string;
  filePath: string;
  startLine: number;
  /** Attributes whose change makes the symbol "changed" (not merely moved). */
  shape: Record<string, string>;
}

export interface GraphSnapshot extends FileTree {
  nodes: Map<string, SnapNode>;
  /**
   * Edge keys (see `edgeKey`) over symbol keys, with how many times each occurs:
   * one per call site. The source is a file's key for top-level code.
   */
  edges: Map<string, number>;
  /**
   * Those of `edges` that some call site reaches otherwise than through an
   * import, by name for one. Only the snapshot of an indexed tree has it right:
   * `applyDiff` doesn't keep it up.
   */
  notByImport: ReadonlySet<string>;
  /**
   * Imports by `importKey`, and the path each reaches in the tree, code or not;
   * null for one that reaches none, as a package doesn't. Like `notByImport`, not kept up by `applyDiff`.
   */
  localImports: ReadonlyMap<string, string | null>;
}

export function importKey(file: string, spec: string): string {
  return `${file}\0${spec}`;
}

/** Kinds that describe structure rather than a symbol someone edits. */
const NON_SYMBOL_KINDS = new Set(['file', 'import', 'export', 'parameter']);

export function isSymbolKind(kind: string): boolean {
  return !NON_SYMBOL_KINDS.has(kind);
}

/** Edges that are scaffolding, not dependencies. */
const NON_DEPENDENCY_EDGES = new Set(['contains']);

// Symbol keys contain NULs, so edge keys use a different separator.
const EDGE_SEP = '\u0001';

export function edgeKey(source: string, kind: string, target: string): string {
  return `${source}${EDGE_SEP}${kind}${EDGE_SEP}${target}`;
}

export function parseEdgeKey(key: string): { source: string; kind: string; target: string } {
  const [source = '', kind = '', target = ''] = key.split(EDGE_SEP);
  return { source, kind, target };
}

/** Human-readable form of a symbol key. */
export function describeKey(key: string): string {
  const [file = '', kind = '', qn = ''] = key.split('\0');
  if (kind === 'file') return `${file} (file)`;
  return `${qn.split('#')[0]} (${kind}, ${file})`;
}

/** Key of a file: what its top-level code, a test's body included, depends from. */
export function fileKey(file: string): string {
  return `${file}\0file\0${file}`;
}

function shapeOf(n: SnapshotNodeInput): Record<string, string> {
  const shape: Record<string, string> = {};
  if (n.signature) shape.signature = n.signature;
  if (n.returnType) shape.returnType = n.returnType;
  if (n.visibility) shape.visibility = n.visibility;
  if (n.isExported !== undefined) shape.exported = String(n.isExported);
  if (n.isAsync) shape.async = 'true';
  if (n.isStatic) shape.static = 'true';
  if (n.isAbstract) shape.abstract = 'true';
  if (n.decorators?.length) shape.decorators = n.decorators.join(',');
  if (n.bodyHash) shape.body = n.bodyHash;
  return shape;
}

export function buildSnapshot(
  nodes: readonly SnapshotNodeInput[],
  edges: readonly SnapshotEdgeInput[],
  tree: Partial<FileTree & Pick<GraphSnapshot, 'localImports'>> = {},
): GraphSnapshot {
  const idToKey = new Map<string, string>();
  // Files are not symbols anyone edits, but a call written at the top level of
  // one, or inside a test's callback, has only the file for its source.
  const fileKeys = new Map<string, string>();
  for (const n of nodes) if (n.kind === 'file') fileKeys.set(n.id, fileKey(n.filePath));
  const out = new Map<string, SnapNode>();
  const ordered = nodes
    .filter((n) => !NON_SYMBOL_KINDS.has(n.kind))
    .slice()
    .sort((a, b) => a.filePath.localeCompare(b.filePath) || a.startLine - b.startLine || a.id.localeCompare(b.id));
  const seen = new Map<string, number>();
  for (const n of ordered) {
    const base = `${n.filePath}\0${n.kind}\0${n.qualifiedName}`;
    const ordinal = seen.get(base) ?? 0;
    seen.set(base, ordinal + 1);
    // Ordinal only when a name repeats, so the common key stays readable.
    const key = ordinal === 0 ? base : `${base}#${ordinal}`;
    idToKey.set(n.id, key);
    out.set(key, {
      key,
      kind: n.kind,
      name: n.name,
      qualifiedName: n.qualifiedName,
      filePath: n.filePath,
      startLine: n.startLine,
      shape: shapeOf(n),
    });
  }
  const edgeCounts = new Map<string, number>();
  const notByImport = new Set<string>();
  for (const e of edges) {
    if (NON_DEPENDENCY_EDGES.has(e.kind)) continue;
    const s = idToKey.get(e.source) ?? fileKeys.get(e.source);
    const t = idToKey.get(e.target);
    if (!s || !t || s === t) continue;
    const key = edgeKey(s, e.kind, t);
    edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    if (e.metadata?.resolvedBy !== 'import') notByImport.add(key);
  }
  return {
    nodes: out,
    edges: edgeCounts,
    notByImport,
    localImports: tree.localImports ?? new Map(),
    files: tree.files ?? new Set(),
    aliases: tree.aliases ?? new Map(),
  };
}

export interface ChangedSymbol {
  key: string;
  /** Names of the attributes that differ, e.g. `signature`, `body`. */
  fields: string[];
  before: SnapNode;
  after: SnapNode;
}

export interface GraphDiff {
  added: SnapNode[];
  removed: SnapNode[];
  changed: ChangedSymbol[];
  /** Same symbol, same shape, different line only. Counted, never listed. */
  movedCount: number;
  /** Dependencies that are new, or written in more places than before. */
  edgesAdded: string[];
  /** Dependencies that are gone, or written in fewer places. */
  edgesRemoved: string[];
  /** How many more (or, below zero, fewer) times each of those edges occurs. */
  edgeDelta: Map<string, number>;
  /** Files of any kind, code or not, that are new or gone. */
  filesAdded: string[];
  filesRemoved: string[];
  /** Folders whose path aliases differ, with the new ones, or null where they are gone. */
  aliasesChanged: Map<string, AliasMap | null>;
}

export function diffGraphs(before: GraphSnapshot, after: GraphSnapshot): GraphDiff {
  const added: SnapNode[] = [];
  const removed: SnapNode[] = [];
  const changed: ChangedSymbol[] = [];
  let movedCount = 0;

  for (const [key, node] of after.nodes) {
    const prev = before.nodes.get(key);
    if (!prev) {
      added.push(node);
      continue;
    }
    const fields = changedFields(prev.shape, node.shape);
    if (fields.length > 0) changed.push({ key, fields, before: prev, after: node });
    else if (prev.startLine !== node.startLine) movedCount += 1;
  }
  for (const [key, node] of before.nodes) if (!after.nodes.has(key)) removed.push(node);

  const edgeDelta = new Map<string, number>();
  for (const [e, count] of after.edges) {
    const delta = count - (before.edges.get(e) ?? 0);
    if (delta !== 0) edgeDelta.set(e, delta);
  }
  for (const [e, count] of before.edges) if (!after.edges.has(e)) edgeDelta.set(e, -count);
  const edgesAdded = [...edgeDelta.keys()].filter((e) => edgeDelta.get(e)! > 0).sort();
  const edgesRemoved = [...edgeDelta.keys()].filter((e) => edgeDelta.get(e)! < 0).sort();
  const aliasesChanged = new Map<string, AliasMap | null>();
  for (const folder of new Set([...before.aliases.keys(), ...after.aliases.keys()])) {
    const now = after.aliases.get(folder) ?? null;
    if (JSON.stringify(now) !== JSON.stringify(before.aliases.get(folder) ?? null)) aliasesChanged.set(folder, now);
  }
  const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
  return {
    added: added.sort(byKey),
    removed: removed.sort(byKey),
    changed: changed.sort(byKey),
    movedCount,
    edgesAdded,
    edgesRemoved,
    edgeDelta,
    filesAdded: [...after.files].filter((f) => !before.files.has(f)),
    filesRemoved: [...before.files].filter((f) => !after.files.has(f)),
    aliasesChanged,
  };
}

/**
 * The snapshot you would get by making `diff`'s change on top of `snap`. Used
 * to replay a run of commits one after another without checking anything out:
 * what an earlier commit introduced is then there for the next one to use.
 * Moves are ignored (a line number is not part of what a caller depends on).
 */
export function applyDiff(snap: GraphSnapshot, diff: GraphDiff): GraphSnapshot {
  const nodes = new Map(snap.nodes);
  for (const n of diff.removed) nodes.delete(n.key);
  for (const n of diff.added) nodes.set(n.key, n);
  for (const c of diff.changed) nodes.set(c.key, c.after);
  const edges = new Map(snap.edges);
  for (const [e, delta] of diff.edgeDelta) {
    const count = (edges.get(e) ?? 0) + delta;
    if (count > 0) edges.set(e, count);
    else edges.delete(e);
  }
  const files = new Set(snap.files);
  for (const f of diff.filesRemoved) files.delete(f);
  for (const f of diff.filesAdded) files.add(f);
  const aliases = new Map(snap.aliases);
  for (const [folder, now] of diff.aliasesChanged) {
    if (now) aliases.set(folder, now);
    else aliases.delete(folder);
  }
  return { nodes, edges, notByImport: snap.notByImport, localImports: snap.localImports, files, aliases };
}

function changedFields(a: Record<string, string>, b: Record<string, string>): string[] {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].filter((n) => a[n] !== b[n]).sort();
}

/** Attributes that change what a caller sees, as opposed to the body. */
export const CONTRACT_FIELDS = ['signature', 'returnType', 'visibility', 'exported', 'static', 'abstract', 'async'];

/**
 * The attributes whose change from `before` to `after` breaks code written
 * against it. A function's signature that only gains optional parameters is not
 * among them.
 */
export function contractBreaks(before: SnapNode, after: SnapNode): string[] {
  return changedFields(before.shape, after.shape).filter(
    (f) => CONTRACT_FIELDS.includes(f) && !(f === 'signature' && signatureStillFits(before, after)),
  );
}

/** Calls written against `expected`'s signature are valid against `actual`'s. */
export function signatureStillFits(expected: SnapNode, actual: SnapNode): boolean {
  if (expected.shape.signature === actual.shape.signature) return true;
  // Elsewhere a signature is not a parameter list: a constant's is its value.
  if (actual.kind !== 'function' && actual.kind !== 'method') return false;
  return acceptsSameCalls(expected.shape.signature, actual.shape.signature);
}

/** One end of a dependency: who depends, and by which kind of edge. */
export interface Dependent {
  source: string;
  kind: string;
}

/**
 * The distinct sources among `uses`, sorted. A file that only imports the
 * symbol is left out when something in that file is listed for using it: it is
 * the same break, seen from the import line.
 */
export function dependentKeys(uses: readonly Dependent[]): string[] {
  const fileOf = (key: string): string => key.split('\0')[0] ?? '';
  const usingFiles = new Set(uses.filter((u) => u.kind !== 'imports').map((u) => fileOf(u.source)));
  const kept = uses.filter((u) => u.kind !== 'imports' || !usingFiles.has(fileOf(u.source)));
  return [...new Set(kept.map((u) => u.source))].sort();
}
