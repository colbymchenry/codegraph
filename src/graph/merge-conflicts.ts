/**
 * Semantic conflicts between two lines of work, found by comparing each
 * side's graph change against their merge-base. A textual merge can be clean
 * and still leave the program broken: one side renames a function while the
 * other adds a call to it. Pure over snapshots, like `graph-diff.ts`.
 */
import {
  contractBreaks,
  dependentKeys,
  describeKey,
  diffGraphs,
  fileKey,
  importKey,
  parseEdgeKey,
  type Dependent,
  type GraphDiff,
  type GraphSnapshot,
} from './graph-diff';
import { reachedPath } from './local-imports';
import { dependencyCheck, importsStillReach, keyAfterRename, nameOf, symbolsByName, type MergedTree } from './merged-tree';

export type ConflictKind =
  | 'both-changed' // same symbol edited differently on both sides
  | 'broken-caller' // one side removes / re-contracts a symbol, or removes a file, the other starts using
  | 'delete-vs-edit'; // one side deletes a file's symbols, the other edits them

export interface SemanticConflict {
  kind: ConflictKind;
  /** Symbol key the conflict is about. */
  key: string;
  /** Which side made the breaking change; `both` for both-changed. */
  side: 'a' | 'b' | 'both';
  message: string;
  /** Symbol keys on the other side that depend on it (broken-caller only). */
  dependents: string[];
}

export interface MergeAnalysis {
  a: GraphDiff;
  b: GraphDiff;
  conflicts: SemanticConflict[];
}

/**
 * `merged` is the tree git's clean merge makes, when the caller has indexed it:
 * what is removed or deleted on one side is then a conflict only if the other
 * side's code doesn't reach it there.
 */
export function analyzeMerge(
  base: GraphSnapshot,
  a: GraphSnapshot,
  b: GraphSnapshot,
  merged?: MergedTree,
): MergeAnalysis {
  const da = diffGraphs(base, a);
  const db = diffGraphs(base, b);
  const second = (writer: GraphSnapshot, breaker: 'a' | 'b'): SecondLook | null => {
    if (!merged) return null;
    const renames = merged.renames[breaker];
    return {
      merged: merged.snapshot,
      renames,
      holds: dependencyCheck(writer, merged.snapshot, renames),
      importsReach: (file) => importsStillReach(file, writer, merged.snapshot, renames),
    };
  };
  const [lookA, lookB] = [second(b, 'a'), second(a, 'b')];
  const callersOfA = brokenCallers(da, db, 'a', lookA);
  const callersOfB = brokenCallers(db, da, 'b', lookB);
  const conflicts: SemanticConflict[] = [
    ...bothChanged(da, db),
    ...callersOfA,
    ...callersOfB,
    ...brokenImports(base, a, b, 'a', lookA, callersOfA),
    ...brokenImports(base, b, a, 'b', lookB, callersOfB),
    ...deleteVsEdit(base, a, b, da, db, 'a', lookA),
    ...deleteVsEdit(base, b, a, db, da, 'b', lookB),
  ];
  conflicts.sort((x, y) => x.key.localeCompare(y.key) || x.kind.localeCompare(y.kind));
  return { a: da, b: db, conflicts };
}

interface SecondLook {
  merged: GraphSnapshot;
  /** Files the breaking side moved. */
  renames: ReadonlyMap<string, string>;
  /** Whether an edge the other side added is still there in the merged tree. */
  holds: (edge: string) => boolean;
  /** Whether the relative imports the other side has in a file work where it went. */
  importsReach: (file: string) => boolean;
}

/** Whether indexing the merged tree could clear one of the conflicts found without it. */
export function mayOnlyHaveMoved(m: MergeAnalysis, a: GraphSnapshot, b: GraphSnapshot): boolean {
  const elsewhere = (side: 'a' | 'b'): ((key: string) => boolean) => {
    const removed = new Map(m[side].removed.map((n) => [n.key, n]));
    const names = symbolsByName(side === 'a' ? a : b);
    return (key) => {
      const gone = removed.get(key);
      return gone !== undefined && names.has(nameOf(gone));
    };
  };
  const moved = { a: elsewhere('a'), b: elsewhere('b') };
  // The importing file may have moved along with what it imports.
  const importerGone = (c: SemanticConflict): boolean =>
    c.key === fileKey(fileOf(c.key)) && c.dependents.some((d) => !(c.side === 'a' ? a : b).files.has(fileOf(d)));
  return m.conflicts.some(
    (c) =>
      c.kind === 'delete-vs-edit' ||
      (c.kind === 'broken-caller' && c.side !== 'both' && (moved[c.side](c.key) || importerGone(c))),
  );
}

function bothChanged(da: GraphDiff, db: GraphDiff): SemanticConflict[] {
  const out: SemanticConflict[] = [];
  const bChanged = new Map(db.changed.map((c) => [c.key, c]));
  for (const c of da.changed) {
    const other = bChanged.get(c.key);
    if (!other) continue;
    // Both sides arrived at the same result: nothing to reconcile.
    const same = JSON.stringify(c.after.shape) === JSON.stringify(other.after.shape);
    if (same) continue;
    out.push({
      kind: 'both-changed',
      key: c.key,
      side: 'both',
      message: `${describeKey(c.key)} is edited on both sides (${[...new Set([...c.fields, ...other.fields])].join(', ')})`,
      dependents: [],
    });
  }
  return out;
}

/**
 * `breaker` removes or re-contracts a symbol; `other` adds a dependency on it.
 * The new dependency exists only in `other`'s graph, so it is found among the
 * edges `other` added, not among the edges of the breaker's graph.
 */
function brokenCallers(
  breaker: GraphDiff,
  other: GraphDiff,
  side: 'a' | 'b',
  look: SecondLook | null,
): SemanticConflict[] {
  /** How it changed, and whether an import of it breaks too, not only a use. */
  const broken = new Map<string, { how: string; breaksImport: boolean; mayHaveMoved: boolean }>();
  for (const r of breaker.removed) broken.set(r.key, { how: 'removed', breaksImport: true, mayHaveMoved: true });
  for (const c of breaker.changed) {
    const fields = contractBreaks(c.before, c.after);
    if (fields.length === 0) continue;
    broken.set(c.key, {
      how: `changed (${c.fields.join(', ')})`,
      breaksImport: fields.includes('exported'),
      mayHaveMoved: false,
    });
  }
  if (broken.size === 0) return [];

  const dependents = new Map<string, Dependent[]>();
  for (const e of other.edgesAdded) {
    const { source, kind, target } = parseEdgeKey(e);
    const change = broken.get(target);
    if (!change || (kind === 'imports' && !change.breaksImport)) continue;
    if (change.mayHaveMoved && look?.holds(e)) continue;
    const list = dependents.get(target) ?? [];
    list.push({ source, kind });
    dependents.set(target, list);
  }
  const out: SemanticConflict[] = [];
  for (const [key, uses] of dependents) {
    const callers = dependentKeys(uses);
    out.push({
      kind: 'broken-caller',
      key,
      side,
      message: `${describeKey(key)} is ${broken.get(key)!.how} on side ${side}, but the other side adds ${callers.length} use(s) of it`,
      dependents: callers,
    });
  }
  return out;
}

function fileOf(key: string): string {
  return key.split('\0')[0] ?? '';
}

/**
 * Imports `writer` adds, by path or alias, of a file the other side moved or deleted. For
 * a JSON or CSS file, or code imported only to run it, no symbol says so.
 */
function brokenImports(
  base: GraphSnapshot,
  breaker: GraphSnapshot,
  writer: GraphSnapshot,
  side: 'a' | 'b',
  look: SecondLook | null,
  /** Already found: an import of a symbol of that file is the same break. */
  callers: readonly SemanticConflict[],
): SemanticConflict[] {
  const known = new Set(callers.flatMap((c) => c.dependents.map((d) => `${fileOf(c.key)}\0${fileOf(d)}`)));
  const importers = new Map<string, Set<string>>();
  for (const [key, reached] of writer.localImports) {
    if (reached === null || base.localImports.has(key)) continue;
    const [file = '', spec = ''] = key.split('\0');
    const was = reachedPath(file, spec, base);
    if (was === null || reachedPath(file, spec, breaker) !== null) continue;
    if (known.has(`${was}\0${file}`)) continue;
    if (look && look.merged.localImports.get(importKey(look.renames.get(file) ?? file, spec))) continue;
    const list = importers.get(was);
    if (list) list.add(fileKey(file));
    else importers.set(was, new Set([fileKey(file)]));
  }
  return [...importers].map(([file, from]) => ({
    kind: 'broken-caller' as const,
    key: fileKey(file),
    side,
    message: breaker.files.has(file)
      ? `${file} is no longer reached by that path on side ${side}, but the other side adds ${from.size} import(s) of it`
      : `${file} is moved or deleted on side ${side}, but the other side adds ${from.size} import(s) of it`,
    dependents: [...from].sort(),
  }));
}

function deleteVsEdit(
  base: GraphSnapshot,
  deleterAfter: GraphSnapshot,
  editorAfter: GraphSnapshot,
  deleter: GraphDiff,
  editor: GraphDiff,
  side: 'a' | 'b',
  look: SecondLook | null,
): SemanticConflict[] {
  const baseFiles = new Map<string, number>();
  for (const n of base.nodes.values()) baseFiles.set(n.filePath, (baseFiles.get(n.filePath) ?? 0) + 1);
  const removedPerFile = new Map<string, number>();
  for (const r of deleter.removed) removedPerFile.set(r.filePath, (removedPerFile.get(r.filePath) ?? 0) + 1);
  // A file the deleter still has symbols in was rewritten, not deleted: a
  // rename inside it removes every old symbol too.
  const filesLeft = new Set<string>();
  for (const n of deleterAfter.nodes.values()) filesLeft.add(n.filePath);

  const editedFiles = new Set<string>();
  for (const n of editor.added) editedFiles.add(n.filePath);
  for (const c of editor.changed) editedFiles.add(c.after.filePath);
  // An import on its own edits no symbol, and is what a move breaks.
  for (const [key, reached] of editorAfter.localImports) {
    if (reached !== null && !base.localImports.has(key)) editedFiles.add(fileOf(key));
  }
  // So does a call in top-level code: a test file often has nothing else.
  for (const e of editor.edgesAdded) editedFiles.add(fileOf(parseEdgeKey(e).source));

  // git carried the edit to where the file went, and it still works from there.
  const landed = (file: string): boolean => {
    if (!look) return false;
    const edited = [...editor.added, ...editor.changed.map((c) => c.after)].filter((n) => n.filePath === file);
    const uses = editor.edgesAdded.filter((e) => fileOf(parseEdgeKey(e).source) === file);
    return (
      edited.every((n) => look.merged.nodes.has(keyAfterRename(n.key, look.renames))) &&
      uses.every(look.holds) &&
      look.importsReach(file)
    );
  };

  const out: SemanticConflict[] = [];
  for (const file of editedFiles) {
    const symbols = baseFiles.get(file);
    const gone = symbols
      ? removedPerFile.get(file) === symbols && !filesLeft.has(file)
      : base.files.has(file) && !deleterAfter.files.has(file);
    if (!gone || landed(file)) continue;
    const to = look?.renames.get(file);
    out.push({
      kind: 'delete-vs-edit',
      key: fileKey(file),
      side,
      message: to
        ? `${file} moves to ${to} on side ${side}, and what the other side adds to it doesn't all resolve from there`
        : `${file} ${symbols ? 'loses all its symbols' : 'is moved or deleted'} on side ${side}, but the other side edits it`,
      dependents: [],
    });
  }
  return out;
}
